//! Transport: run a POSIX shell script on a machine and collect its stdout.
//!
//! Local machines run `sh -s`; remote machines run `ssh <dest> sh -s` through the
//! system OpenSSH client, so `~/.ssh/config`, the user's agent and Tailscale names
//! all just work. A ControlMaster socket keeps one connection per host warm.
//! Nothing is installed on the remote side.

use crate::config::MachineConfig;
use anyhow::{Context, Result, anyhow, bail};
use std::os::unix::fs::{DirBuilderExt, MetadataExt};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::process::{ChildStdin, Command};

/// Exit code scripts use to signal an optimistic-concurrency conflict.
pub const CONFLICT_EXIT: i32 = 3;

#[derive(Debug)]
pub struct ScriptError {
    pub code: Option<i32>,
    pub stderr: String,
}

impl std::fmt::Display for ScriptError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "script failed (exit {:?}): {}", self.code, self.stderr.trim())
    }
}
impl std::error::Error for ScriptError {}

pub enum Host {
    Local,
    Ssh { dest: String },
}

impl Host {
    pub fn for_machine(m: &MachineConfig) -> Host {
        match &m.ssh {
            Some(dest) => Host::Ssh { dest: dest.clone() },
            None => Host::Local,
        }
    }

    /// Run `script` and return its stdout.
    ///
    /// `idle` is an inactivity limit, not a deadline: the run fails only when no bytes
    /// have moved in either direction (script sent, output received) for that long.
    /// Large writes over a slow link (a skill with megabytes of assets) take as long as
    /// they need, while a dead connection or a stuck remote still fails promptly.
    pub async fn run(&self, script: &str, idle: Duration) -> Result<Vec<u8>> {
        let mut cmd = match self {
            Host::Local => {
                let mut c = Command::new("sh");
                c.arg("-s");
                c
            }
            Host::Ssh { dest } => {
                let mut c = Command::new("ssh");
                c.args(ssh_options()).arg("--").arg(dest).arg("sh -s");
                c
            }
        };
        if std::env::var_os("SSH_AUTH_SOCK").is_none()
            && let Some(sock) = find_agent_socket()
        {
            cmd.env("SSH_AUTH_SOCK", sock);
        }
        cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
        cmd.kill_on_drop(true);

        let mut child = cmd.spawn().context("spawning shell")?;
        let stdin = child.stdin.take().ok_or_else(|| anyhow!("no stdin"))?;
        let stdout = child.stdout.take().ok_or_else(|| anyhow!("no stdout"))?;
        let stderr = child.stderr.take().ok_or_else(|| anyhow!("no stderr"))?;

        let activity = Activity::new();
        let work = async {
            let (_, out, err, status) = tokio::join!(
                feed(stdin, script.as_bytes(), &activity),
                drain(stdout, &activity),
                drain(stderr, &activity),
                child.wait(),
            );
            Ok::<_, std::io::Error>((out?, err?, status?))
        };
        // On a stall, `work` is dropped and then `child`, which kills the process.
        let (stdout, stderr, status) = tokio::select! {
            r = work => r?,
            () = activity.stalled(idle) => {
                bail!("no progress for {}s (connection stalled?)", idle.as_secs())
            }
        };
        if !status.success() {
            let stderr = String::from_utf8_lossy(&stderr).into_owned();
            if matches!(self, Host::Ssh { .. }) && status.code() == Some(255) {
                bail!("ssh connection failed: {}", stderr.trim());
            }
            return Err(ScriptError { code: status.code(), stderr }.into());
        }
        Ok(stdout)
    }
}

/// When bytes last moved through any of a child's pipes.
struct Activity {
    start: Instant,
    last_ms: AtomicU64,
}

impl Activity {
    fn new() -> Self {
        Activity { start: Instant::now(), last_ms: AtomicU64::new(0) }
    }

    fn touch(&self) {
        let ms = self.start.elapsed().as_millis() as u64;
        self.last_ms.store(ms, Ordering::Relaxed);
    }

    /// Resolves once nothing has moved for `idle`.
    async fn stalled(&self, idle: Duration) {
        loop {
            let last = self.start + Duration::from_millis(self.last_ms.load(Ordering::Relaxed));
            let deadline = last + idle;
            if Instant::now() >= deadline {
                return;
            }
            tokio::time::sleep_until(deadline.into()).await;
        }
    }
}

/// Write the script in chunks, recording progress, then close stdin so `sh -s` sees EOF.
async fn feed(mut stdin: ChildStdin, script: &[u8], activity: &Activity) {
    for chunk in script.chunks(64 * 1024) {
        // A write error means the shell exited early (e.g. a conflict); its exit
        // status and stderr tell the story, so the error itself is not interesting.
        if stdin.write_all(chunk).await.is_err() {
            return;
        }
        activity.touch();
    }
    let _ = stdin.shutdown().await;
}

async fn drain(mut r: impl AsyncRead + Unpin, activity: &Activity) -> std::io::Result<Vec<u8>> {
    let mut out = Vec::new();
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        let n = r.read(&mut buf).await?;
        if n == 0 {
            return Ok(out);
        }
        activity.touch();
        out.extend_from_slice(&buf[..n]);
    }
}

fn runtime_dir() -> PathBuf {
    std::env::var_os("XDG_RUNTIME_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir)
}

/// `sun_path` holds 104 bytes on macOS/BSD and 108 on Linux; use the smaller.
const SUN_PATH_LEN: usize = 104;
/// `ssh` binds the master socket at `<ControlPath>.<16 random chars>` before
/// renaming it, so that longer name must fit too (with its NUL terminator).
const MASTER_TEMP_SUFFIX: usize = 17;
/// `cm-%C` once `%C` expands to a 40-char hex hash.
const SOCKET_NAME_LEN: usize = 3 + 40;

/// Whether a ControlMaster socket in `dir` fits in a Unix socket address.
fn socket_dir_fits(dir: &Path) -> bool {
    dir.as_os_str().len() + 1 + SOCKET_NAME_LEN + MASTER_TEMP_SUFFIX < SUN_PATH_LEN
}

/// A private directory for ControlMaster sockets whose paths fit in `sun_path`.
/// macOS's per-user `TMPDIR` is too deep, so fall back to `/tmp/hm-<uid>`.
/// `None` disables connection sharing rather than failing every ssh call.
fn control_dir() -> Option<PathBuf> {
    let preferred = runtime_dir().join("harness-manager");
    if socket_dir_fits(&preferred) && std::fs::create_dir_all(&preferred).is_ok() {
        return Some(preferred);
    }
    // SAFETY: geteuid has no preconditions and cannot fail.
    let uid = unsafe { libc::geteuid() };
    let dir = PathBuf::from(format!("/tmp/hm-{uid}"));
    let _ = std::fs::DirBuilder::new().mode(0o700).create(&dir);
    // /tmp is shared: only use a real directory that we own and nobody else can enter.
    let meta = std::fs::symlink_metadata(&dir).ok()?;
    (meta.is_dir() && meta.uid() == uid && meta.mode() & 0o077 == 0).then_some(dir)
}

fn ssh_options() -> Vec<String> {
    let mut opts: Vec<String> =
        vec!["-o".into(), "BatchMode=yes".into(), "-o".into(), "ConnectTimeout=10".into()];
    if let Some(dir) = control_dir() {
        opts.extend([
            "-o".into(),
            "ControlMaster=auto".into(),
            "-o".into(),
            format!("ControlPath={}/cm-%C", dir.display()),
            "-o".into(),
            "ControlPersist=5m".into(),
        ]);
    }
    opts.push("-T".into());
    opts
}

/// Apps launched from a compositor started on a TTY often lack `SSH_AUTH_SOCK`.
/// Fall back to well-known agent sockets so key-based logins still work.
fn find_agent_socket() -> Option<PathBuf> {
    let rt = runtime_dir();
    [
        rt.join("gcr/ssh"),
        rt.join("keyring/ssh"),
        rt.join("ssh-agent.socket"),
        rt.join("gnupg/S.gpg-agent.ssh"),
    ]
    .into_iter()
    .find(|p| p.exists())
}

/// Quote a string for POSIX sh.
pub fn sq(s: &str) -> String {
    format!("'{}'", s.replace('\'', r"'\''"))
}

/// Shared shell helpers prepended to every script.
pub const PRELUDE: &str = r#"
set -u
H="$HOME"
if command -v sha256sum >/dev/null 2>&1; then SHA="sha256sum"; else SHA="shasum -a 256"; fi
sha() { $SHA | cut -d' ' -f1; }
b64() { base64 | tr -d '\n'; }
mt() { stat -c %Y "$1" 2>/dev/null || stat -f %m "$1" 2>/dev/null || echo 0; }
sz() { wc -c < "$1" | tr -d ' '; }
# Content hash of a directory tree (ignores dotfiles), stable across machines.
tree() { (cd "$1" && find . -type f ! -path '*/.*' -exec $SHA {} + | LC_ALL=C sort -k2 | sha); }
"#;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn macos_tmpdir_is_too_long_for_control_sockets() {
        // The TMPDIR from issue #4.
        let tmp = Path::new("/var/folders/7_/pnb5bwcn6w595gs07q156h440000gn/T/harness-manager");
        assert!(!socket_dir_fits(tmp));
        assert!(socket_dir_fits(Path::new("/tmp/hm-501")));
        assert!(socket_dir_fits(Path::new("/run/user/1000/harness-manager")));
    }

    fn rt() -> tokio::runtime::Runtime {
        tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap()
    }

    #[test]
    fn slow_but_steady_output_outlives_the_idle_limit() {
        let script = "for i in 1 2 3 4 5 6; do echo $i; sleep 0.2; done\n";
        let out = rt().block_on(Host::Local.run(script, Duration::from_millis(700))).unwrap();
        assert_eq!(String::from_utf8(out).unwrap(), "1\n2\n3\n4\n5\n6\n");
    }

    #[test]
    fn a_silent_script_times_out() {
        let err = rt().block_on(Host::Local.run("sleep 5\n", Duration::from_millis(300))).unwrap_err();
        assert!(err.to_string().contains("no progress"), "{err}");
    }

    #[test]
    fn a_large_script_is_fed_completely() {
        // Well past the pipe buffer, so the writer must keep feeding while the shell reads.
        let payload = "x".repeat(4 * 1024 * 1024);
        let script = format!("wc -c <<'EOF'\n{payload}\nEOF\n");
        let out = rt().block_on(Host::Local.run(&script, Duration::from_secs(10))).unwrap();
        assert_eq!(String::from_utf8(out).unwrap().trim(), (payload.len() + 1).to_string());
    }

    #[test]
    fn a_failing_script_reports_its_stderr() {
        let err = rt().block_on(Host::Local.run("echo boom >&2; exit 7\n", Duration::from_secs(5))).unwrap_err();
        let se = err.downcast_ref::<ScriptError>().unwrap();
        assert_eq!(se.code, Some(7));
        assert_eq!(se.stderr.trim(), "boom");
    }
}
