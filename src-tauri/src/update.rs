//! Self-update for source installs: the app knows the checkout it was built from
//! (`install.sh`), fetches it, and can rerun `install.sh --update`.

use anyhow::{Context, Result, bail};
use serde::Serialize;
use std::path::Path;
use std::time::Duration;
use tokio::process::Command;

pub const VERSION: &str = env!("CARGO_PKG_VERSION");
pub const COMMIT: &str = env!("HM_COMMIT");
pub const SOURCE_DIR: &str = env!("HM_SOURCE_DIR");

#[derive(Debug, Serialize)]
pub struct UpdateInfo {
    pub version: &'static str,
    /// Commit this binary was built from (empty if built outside git).
    pub commit: &'static str,
    pub source_dir: &'static str,
    /// e.g. `origin/main`
    pub upstream: Option<String>,
    /// Commits on the upstream that this build does not have.
    pub behind: u32,
    /// Subjects of the newest upstream commits (at most 8).
    pub changes: Vec<String>,
    /// Web page showing what changed (GitHub compare view), when the remote is on GitHub.
    pub url: Option<String>,
    pub error: Option<String>,
}

/// PATH additions so a GUI-launched app finds git, cargo and pnpm.
fn tool_path() -> String {
    let home = std::env::var("HOME").unwrap_or_default();
    let mut dirs: Vec<String> = [
        ".cargo/bin",
        ".local/share/mise/shims",
        ".local/share/pnpm",
        "Library/pnpm",
        ".volta/bin",
        ".bun/bin",
        ".local/bin",
    ]
    .iter()
    .map(|d| format!("{home}/{d}"))
    .collect();
    dirs.extend(["/opt/homebrew/bin", "/usr/local/bin"].map(String::from));
    if let Ok(p) = std::env::var("PATH") {
        dirs.push(p);
    }
    dirs.join(":")
}

async fn git(args: &[&str], timeout: u64) -> Result<String> {
    let fut = Command::new("git")
        .arg("-C")
        .arg(SOURCE_DIR)
        .args(args)
        .env("PATH", tool_path())
        .env("GIT_TERMINAL_PROMPT", "0")
        .kill_on_drop(true)
        .output();
    let out = tokio::time::timeout(Duration::from_secs(timeout), fut)
        .await
        .context("git timed out")??;
    if !out.status.success() {
        bail!("git {}: {}", args.join(" "), String::from_utf8_lossy(&out.stderr).trim());
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

pub async fn check() -> UpdateInfo {
    let mut info = UpdateInfo {
        version: VERSION,
        commit: COMMIT,
        source_dir: SOURCE_DIR,
        upstream: None,
        behind: 0,
        changes: vec![],
        url: None,
        error: None,
    };
    if let Err(e) = check_into(&mut info).await {
        info.error = Some(format!("{e:#}"));
    }
    info
}

async fn check_into(info: &mut UpdateInfo) -> Result<()> {
    if COMMIT.is_empty() {
        bail!("this build was not made from a git checkout");
    }
    if !Path::new(SOURCE_DIR).join(".git").exists() {
        bail!("source checkout {SOURCE_DIR} is gone; reinstall from a clone to get updates");
    }
    let upstream = git(&["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], 10)
        .await
        .context("the checkout's branch has no upstream")?;
    let remote = upstream.split('/').next().unwrap_or("origin").to_string();
    git(&["fetch", "--quiet", &remote], 60).await?;
    let range = format!("{COMMIT}..{upstream}");
    info.behind = git(&["rev-list", "--count", &range], 10).await?.parse().unwrap_or(0);
    if info.behind > 0 {
        info.changes = git(&["log", "--format=%s", "-n", "8", &range], 10)
            .await?
            .lines()
            .map(String::from)
            .collect();
    }
    if let Ok(remote_url) = git(&["remote", "get-url", &remote], 10).await {
        let branch = upstream.split_once('/').map(|(_, b)| b).unwrap_or("main");
        info.url = github_web(&remote_url).map(|w| {
            if info.behind > 0 { format!("{w}/compare/{}...{branch}", &COMMIT[..COMMIT.len().min(12)]) } else { w }
        });
    }
    info.upstream = Some(upstream);
    Ok(())
}

/// `https://github.com/o/r(.git)` or `git@github.com:o/r(.git)` -> `https://github.com/o/r`.
fn github_web(remote: &str) -> Option<String> {
    let path = remote
        .trim()
        .strip_prefix("https://github.com/")
        .or_else(|| remote.trim().strip_prefix("git@github.com:"))
        .or_else(|| remote.trim().strip_prefix("ssh://git@github.com/"))?;
    let path = path.trim_end_matches('/').trim_end_matches(".git");
    (path.split('/').count() == 2).then(|| format!("https://github.com/{path}"))
}

/// Open an https URL in the default browser.
pub fn open_url(url: &str) -> Result<()> {
    if !url.starts_with("https://") || url.chars().any(|c| c.is_whitespace() || c.is_control()) {
        bail!("refusing to open {url:?}");
    }
    let opener = if cfg!(target_os = "macos") { "open" } else { "xdg-open" };
    std::process::Command::new(opener)
        .arg(url)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .with_context(|| format!("could not run {opener}"))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    #[test]
    fn github_urls() {
        use super::github_web;
        assert_eq!(github_web("https://github.com/o/r.git").as_deref(), Some("https://github.com/o/r"));
        assert_eq!(github_web("git@github.com:o/r.git").as_deref(), Some("https://github.com/o/r"));
        assert_eq!(github_web("https://gitlab.com/o/r"), None);
    }
}

#[derive(Debug, Serialize)]
pub struct InstallResult {
    pub ok: bool,
    /// Last part of the installer output.
    pub log: String,
}

/// Run `install.sh --update` in the source checkout (pull, rebuild, reinstall).
pub async fn install() -> Result<InstallResult> {
    let script = Path::new(SOURCE_DIR).join("install.sh");
    if !script.exists() {
        bail!("{} not found", script.display());
    }
    let fut = Command::new("sh")
        .arg(&script)
        .arg("--update")
        .current_dir(SOURCE_DIR)
        .env("PATH", tool_path())
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("NO_COLOR", "1")
        .kill_on_drop(true)
        .output();
    let out = tokio::time::timeout(Duration::from_secs(30 * 60), fut)
        .await
        .context("update timed out after 30 minutes")??;
    let mut log = String::from_utf8_lossy(&out.stdout).into_owned();
    log.push_str(&String::from_utf8_lossy(&out.stderr));
    let tail: String = log.chars().rev().take(4000).collect::<Vec<_>>().into_iter().rev().collect();
    Ok(InstallResult { ok: out.status.success(), log: tail })
}

/// Start the freshly installed binary and let the caller exit.
pub fn relaunch() -> Result<()> {
    let exe = std::env::current_exe()?;
    // On Linux, /proc/self/exe of a replaced binary reads "<path> (deleted)".
    let exe = std::path::PathBuf::from(exe.to_string_lossy().trim_end_matches(" (deleted)").to_string());
    std::process::Command::new(&exe)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .with_context(|| format!("could not start {}", exe.display()))?;
    Ok(())
}
