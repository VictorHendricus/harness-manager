//! Transport: run a POSIX shell script on a machine and collect its stdout.
//!
//! Local machines run `sh -s`; remote machines run `ssh <dest> sh -s` through the
//! system OpenSSH client, so `~/.ssh/config`, the user's agent and Tailscale names
//! all just work. A ControlMaster socket keeps one connection per host warm.
//! Nothing is installed on the remote side.

use crate::config::MachineConfig;
use anyhow::{Context, Result, anyhow, bail};
use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;
use tokio::io::AsyncWriteExt;
use tokio::process::Command;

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

    pub async fn run(&self, script: &str, timeout: Duration) -> Result<Vec<u8>> {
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
        let mut stdin = child.stdin.take().ok_or_else(|| anyhow!("no stdin"))?;
        let script = script.to_owned();
        let writer = tokio::spawn(async move {
            let _ = stdin.write_all(script.as_bytes()).await;
            let _ = stdin.shutdown().await;
        });
        let out = tokio::time::timeout(timeout, child.wait_with_output())
            .await
            .map_err(|_| anyhow!("timed out after {}s", timeout.as_secs()))??;
        let _ = writer.await;
        if !out.status.success() {
            let stderr = String::from_utf8_lossy(&out.stderr).into_owned();
            if matches!(self, Host::Ssh { .. }) && out.status.code() == Some(255) {
                bail!("ssh connection failed: {}", stderr.trim());
            }
            return Err(ScriptError { code: out.status.code(), stderr }.into());
        }
        Ok(out.stdout)
    }
}

fn runtime_dir() -> PathBuf {
    std::env::var_os("XDG_RUNTIME_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir)
}

fn ssh_options() -> Vec<String> {
    let dir = runtime_dir().join("harness-manager");
    let _ = std::fs::create_dir_all(&dir);
    vec![
        "-o".into(),
        "BatchMode=yes".into(),
        "-o".into(),
        "ConnectTimeout=10".into(),
        "-o".into(),
        "ControlMaster=auto".into(),
        "-o".into(),
        format!("ControlPath={}/cm-%C", dir.display()),
        "-o".into(),
        "ControlPersist=5m".into(),
        "-T".into(),
    ]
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
