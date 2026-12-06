//! Self-update through GitHub Releases.
//!
//! `check` asks the Releases API for the newest release (stable only, unless
//! `[updates] prereleases = true`). `install` downloads the build attached to that
//! release (`install.sh --binary`); without one for this platform it builds the tag from a
//! clean clone in `~/.cache/harness-manager/src`, never touching a development checkout.

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};
use std::cmp::Ordering;
use std::path::PathBuf;
use std::time::Duration;
use tokio::process::Command;

pub const VERSION: &str = env!("CARGO_PKG_VERSION");
pub const COMMIT: &str = env!("HM_COMMIT");
/// `https://github.com/<owner>/<repo>`, from Cargo.toml.
pub const REPO: &str = env!("CARGO_PKG_REPOSITORY");

#[derive(Debug, Serialize)]
pub struct UpdateInfo {
    pub version: &'static str,
    /// Commit this binary was built from (empty if built outside git).
    pub commit: &'static str,
    /// Newest release newer than this build, if any.
    pub latest: Option<Release>,
    pub error: Option<String>,
}

#[derive(Debug, Serialize, Clone)]
pub struct Release {
    pub tag: String,
    pub name: String,
    pub prerelease: bool,
    /// Release page with the notes.
    pub url: String,
}

#[derive(Deserialize)]
struct GhRelease {
    tag_name: String,
    name: Option<String>,
    prerelease: bool,
    draft: bool,
    html_url: String,
}

/// PATH additions so a GUI-launched app finds git, curl, cargo and pnpm.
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

fn repo_slug() -> Result<&'static str> {
    REPO.strip_prefix("https://github.com/")
        .map(|s| s.trim_end_matches('/'))
        .filter(|s| s.split('/').count() == 2)
        .context("Cargo.toml `repository` is not a GitHub URL")
}

pub async fn check(prereleases: bool) -> UpdateInfo {
    let (latest, error) = match newest(prereleases).await {
        Ok(r) => (r, None),
        Err(e) => (None, Some(format!("{e:#}"))),
    };
    UpdateInfo { version: VERSION, commit: COMMIT, latest, error }
}

async fn newest(prereleases: bool) -> Result<Option<Release>> {
    let url = format!("https://api.github.com/repos/{}/releases?per_page=30", repo_slug()?);
    let fut = Command::new("curl")
        .args(["-fsSL", "--max-time", "20", "-H", "Accept: application/vnd.github+json", &url])
        .env("PATH", tool_path())
        .kill_on_drop(true)
        .output();
    let out = tokio::time::timeout(Duration::from_secs(30), fut).await.context("timed out")??;
    if !out.status.success() {
        bail!("could not reach GitHub: {}", String::from_utf8_lossy(&out.stderr).trim());
    }
    let all: Vec<GhRelease> = serde_json::from_slice(&out.stdout).context("unexpected GitHub response")?;
    let current = Version::parse(VERSION).context("bad build version")?;
    let best = all
        .into_iter()
        .filter(|r| !r.draft && (prereleases || !r.prerelease))
        .filter_map(|r| Version::parse(&r.tag_name).map(|v| (v, r)))
        .filter(|(v, _)| *v > current)
        .max_by(|a, b| a.0.cmp(&b.0));
    Ok(best.map(|(_, r)| Release {
        name: r.name.filter(|n| !n.trim().is_empty()).unwrap_or_else(|| r.tag_name.clone()),
        tag: r.tag_name,
        prerelease: r.prerelease,
        url: r.html_url,
    }))
}

/// Semantic version: `v1.2.3` or `1.2.3-beta.1`.
#[derive(Debug, PartialEq, Eq)]
struct Version {
    core: [u64; 3],
    pre: Vec<String>,
}

impl Version {
    fn parse(s: &str) -> Option<Version> {
        let s = s.trim().trim_start_matches('v');
        let (core, pre) = match s.split_once('-') {
            Some((c, p)) => (c, p.split('.').map(String::from).collect()),
            None => (s, vec![]),
        };
        let mut it = core.split('.').map(|n| n.parse::<u64>());
        let v = [it.next()?.ok()?, it.next()?.ok()?, it.next()?.ok()?];
        it.next().is_none().then_some(Version { core: v, pre })
    }
}

impl Ord for Version {
    fn cmp(&self, o: &Self) -> Ordering {
        self.core.cmp(&o.core).then_with(|| match (self.pre.is_empty(), o.pre.is_empty()) {
            (true, true) => Ordering::Equal,
            (true, false) => Ordering::Greater, // 1.0.0 > 1.0.0-beta
            (false, true) => Ordering::Less,
            (false, false) => {
                for (a, b) in self.pre.iter().zip(&o.pre) {
                    let c = match (a.parse::<u64>(), b.parse::<u64>()) {
                        (Ok(x), Ok(y)) => x.cmp(&y),
                        (Ok(_), Err(_)) => Ordering::Less,
                        (Err(_), Ok(_)) => Ordering::Greater,
                        _ => a.cmp(b),
                    };
                    if c != Ordering::Equal {
                        return c;
                    }
                }
                self.pre.len().cmp(&o.pre.len())
            }
        })
    }
}

impl PartialOrd for Version {
    fn partial_cmp(&self, o: &Self) -> Option<Ordering> {
        Some(self.cmp(o))
    }
}

fn build_dir() -> PathBuf {
    let base = std::env::var_os("XDG_CACHE_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(std::env::var("HOME").unwrap_or_default()).join(".cache"));
    base.join("harness-manager").join("src")
}

#[derive(Debug, Serialize)]
pub struct InstallResult {
    pub ok: bool,
    /// Last part of the build output.
    pub log: String,
}

/// Install release `tag`: prebuilt download, or a source build as fallback.
pub async fn install(tag: &str) -> Result<InstallResult> {
    if !tag.starts_with('v') || !tag.chars().all(|c| c.is_ascii_alphanumeric() || ".-_".contains(c)) {
        bail!("invalid release tag {tag:?}");
    }
    let dir = build_dir();
    // Prefer the prebuilt archive attached to the release (install.sh --binary from that tag);
    // fall back to building the tag from a clean clone when there is none for this platform.
    let script = r#"set -eu
repo=$1; tag=$2; d=$3; slug=$4
f=$(mktemp)
if curl -fsSL "https://raw.githubusercontent.com/$slug/$tag/install.sh" -o "$f" && sh "$f" --binary --version "$tag"; then
  rm -f "$f"; exit 0
fi
rm -f "$f"
echo "==> No prebuilt build for this platform; building $tag from source"
if [ ! -d "$d/.git" ]; then rm -rf "$d"; mkdir -p "$(dirname "$d")"; git clone --quiet "$repo" "$d"; fi
cd "$d"
git remote set-url origin "$repo"
git fetch --quiet --force --tags origin
git checkout --quiet --force --detach "refs/tags/$tag"
git clean --quiet -fd
sh ./install.sh --source
"#;
    let fut = Command::new("sh")
        .args(["-c", script, "sh", &format!("{REPO}.git"), tag])
        .arg(&dir)
        .arg(repo_slug()?)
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
    let exe = PathBuf::from(exe.to_string_lossy().trim_end_matches(" (deleted)").to_string());
    std::process::Command::new(&exe)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .with_context(|| format!("could not start {}", exe.display()))?;
    Ok(())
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
    use super::Version;

    fn v(s: &str) -> Version {
        Version::parse(s).unwrap()
    }

    #[test]
    fn version_order() {
        assert!(v("v0.2.0") > v("0.1.9"));
        assert!(v("1.0.0") > v("1.0.0-rc.1"));
        assert!(v("1.0.0-beta.2") > v("1.0.0-beta.1"));
        assert!(v("1.0.0-beta.10") > v("1.0.0-beta.9"));
        assert!(v("1.0.0-rc.1") > v("1.0.0-beta.3"));
        assert!(Version::parse("latest").is_none());
        assert!(Version::parse("1.2").is_none());
    }
}
