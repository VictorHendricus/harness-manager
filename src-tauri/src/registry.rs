//! Install skills from the open skills registry (skills.sh) through the `skills` CLI.
//!
//! Nothing is installed on a machine directly. `fetch` runs `npx skills add` inside a
//! throwaway staging folder on the fleet machine, so every skill can be reviewed first;
//! `import` copies the chosen ones into the fleet repo and records where they came from
//! (`metadata.source`, `metadata.source_tree`). Deploying is the usual fleet flow.

use crate::config::{Config, FleetInfo};
use crate::harness::FLEET;
use crate::host::{Host, PRELUDE, sq};
use crate::ops::{self, BACKUP_FN, WriteOutcome};
use crate::skill;
use anyhow::{Context, Result, bail};
use base64::Engine;
use serde::{Deserialize, Serialize};
use std::time::Duration;

/// Pinned CLI version: `npx` runs whatever the registry serves, so never `@latest`.
pub const CLI: &str = "skills@1.9.0";

const STAGING: &str = ".cache/harness-manager/registry";

/// Make a Node install findable when the app was started without a login shell's PATH.
const NODE_ENV: &str = r#"
for d in "$H/.local/share/mise/shims" "$H/.volta/bin" "$H/.local/bin" "$H/.bun/bin" /usr/local/bin /opt/homebrew/bin; do
  [ -d "$d" ] && PATH="$d:$PATH"
done
if [ -d "$H/.nvm/versions/node" ]; then
  n=$(ls -d "$H"/.nvm/versions/node/*/bin 2>/dev/null | tail -1); [ -n "$n" ] && PATH="$n:$PATH"
fi
export PATH DISABLE_TELEMETRY=1 DO_NOT_TRACK=1 NO_COLOR=1 FORCE_COLOR=0 CI=1
command -v npx >/dev/null 2>&1 || { printf 'ERR\tnpx not found: install Node.js on the fleet machine\n'; exit 0; }
"#;

fn info(cfg: &Config) -> Result<FleetInfo> {
    cfg.fleet_info().context("no [fleet] repository configured")
}

fn host(cfg: &Config, f: &FleetInfo) -> Result<Host> {
    Ok(Host::for_machine(cfg.machine(&f.machine)?))
}

/// `owner/repo`, `owner/repo@skill`, or an https URL. Rejects anything that could be read as a flag.
fn check_source(source: &str) -> Result<()> {
    let s = source.trim();
    if s.is_empty() || s.starts_with('-') || s.chars().any(|c| c.is_whitespace() || c.is_control()) {
        bail!("invalid source {source:?}: use owner/repo, owner/repo@skill or a URL");
    }
    Ok(())
}

fn strip_ansi(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut it = s.chars().peekable();
    while let Some(c) = it.next() {
        if c == '\u{1b}' {
            if it.peek() == Some(&'[') {
                it.next();
                for c in it.by_ref() {
                    if c.is_ascii_alphabetic() {
                        break;
                    }
                }
            }
            continue;
        }
        out.push(c);
    }
    out
}

fn err_line(text: &str) -> Option<String> {
    text.lines().find_map(|l| l.strip_prefix("ERR\t")).map(|e| e.trim().to_string())
}

#[derive(Debug, Serialize, Clone)]
pub struct Hit {
    /// `owner/repo`
    pub source: String,
    pub skill: String,
    pub installs: String,
    pub url: Option<String>,
}

pub async fn search(cfg: &Config, query: &str) -> Result<Vec<Hit>> {
    let q = query.trim();
    if q.is_empty() {
        return Ok(vec![]);
    }
    let f = info(cfg)?;
    let script = format!(
        r#"{PRELUDE}{NODE_ENV}
cd "$(mktemp -d)"
npx -y {CLI} find {q} </dev/null 2>&1 || :
"#,
        q = sq(q)
    );
    let out = host(cfg, &f)?.run(&script, Duration::from_secs(90)).await?;
    let text = strip_ansi(&String::from_utf8_lossy(&out));
    if let Some(e) = err_line(&text) {
        bail!(e);
    }
    Ok(parse_find(&text))
}

/// Lines look like `owner/repo@skill 12.3K installs`, followed by `└ https://skills.sh/...`.
fn parse_find(text: &str) -> Vec<Hit> {
    let mut hits: Vec<Hit> = Vec::new();
    for line in text.lines().map(str::trim) {
        if let Some(url) = line.strip_prefix('└').map(str::trim) {
            if let Some(h) = hits.last_mut() {
                h.url.get_or_insert_with(|| url.to_string());
            }
            continue;
        }
        let mut parts = line.split_whitespace();
        let (Some(id), Some(n), Some("installs")) = (parts.next(), parts.next(), parts.next()) else {
            continue;
        };
        let Some((source, skill)) = id.split_once('@') else { continue };
        if !source.contains('/') {
            continue;
        }
        hits.push(Hit { source: source.into(), skill: skill.into(), installs: n.into(), url: None });
    }
    hits
}

/// Boil the CLI's boxed, spinner-laden output down to its error lines.
fn cli_error(out: &str) -> String {
    let lines: Vec<String> = out
        .split(['\n', '\r'])
        .map(|l| l.trim_matches(|c: char| c.is_whitespace() || "│■◇●└┌◒◐◓◑".contains(c)).to_string())
        .filter(|l| !l.is_empty() && !l.contains("Cloning repository") && !l.starts_with("Tip:") && l != "Canceled")
        .collect();
    let key: Vec<&String> = lines
        .iter()
        .filter(|l| l.contains("[SKILLS_") || l.contains("rror") || l.starts_with("Failed") || l.starts_with("No "))
        .collect();
    let pick: Vec<&String> = if key.is_empty() { lines.iter().rev().take(3).rev().collect() } else { key };
    pick.iter().map(|s| s.as_str()).collect::<Vec<_>>().join(" — ")
}

#[derive(Debug, Serialize)]
pub struct Candidate {
    pub name: String,
    pub description: Option<String>,
    pub tree: String,
    pub files: u32,
    pub content: String,
    pub lints: Vec<String>,
}

#[derive(Debug, Serialize)]
pub struct Fetched {
    /// Staging folder id, passed back to `import`.
    pub id: String,
    pub source: String,
    pub skills: Vec<Candidate>,
}

/// Download every skill in `source` into a fresh staging folder for review.
pub async fn fetch(cfg: &Config, source: &str) -> Result<Fetched> {
    check_source(source)?;
    let f = info(cfg)?;
    // `owner/repo@skill` already names one skill; otherwise take all of them.
    let pick = if source.contains('@') && !source.contains("://") { "" } else { "--skill '*'" };
    let script = format!(
        r#"{PRELUDE}{NODE_ENV}
root="$H"/{STAGING}
mkdir -p "$root"
find "$root" -mindepth 1 -maxdepth 1 -mmin +720 -exec rm -rf {{}} + 2>/dev/null || :
id=$(date +%Y%m%d%H%M%S)-$$
w="$root/$id"; mkdir -p "$w"; cd "$w"
if ! out=$(npx -y {CLI} add {src} {pick} -a claude-code --copy -y </dev/null 2>&1); then
  cd "$root"; rm -rf "$w"
  printf 'FAIL\t%s\n' "$(printf '%s' "$out" | tail -c 4000 | b64)"; exit 0
fi
printf 'ID\t%s\n' "$id"
for d in .claude/skills/*/ .agents/skills/*/; do
  [ -f "$d/SKILL.md" ] || continue
  d=${{d%/}}
  printf 'S\t%s\t%s\t%s\t%s\n' "$(basename "$d")" "$(tree "$d")" "$(find "$d" -type f ! -path '*/.*' | wc -l | tr -d ' ')" "$(b64 < "$d/SKILL.md")"
done
"#,
        src = sq(source.trim()),
    );
    let out = host(cfg, &f)?.run(&script, Duration::from_secs(180)).await?;
    let text = String::from_utf8_lossy(&out);
    if let Some(e) = err_line(&text) {
        bail!(e);
    }
    if let Some(b64) = text.lines().find_map(|l| l.strip_prefix("FAIL\t")) {
        let raw = base64::engine::general_purpose::STANDARD.decode(b64.trim()).unwrap_or_default();
        bail!("skills CLI failed: {}", cli_error(&strip_ansi(&String::from_utf8_lossy(&raw))));
    }
    let mut fetched = Fetched { id: String::new(), source: source.trim().to_string(), skills: vec![] };
    for line in text.lines() {
        let p: Vec<&str> = line.split('\t').collect();
        match p.as_slice() {
            ["ID", id] => fetched.id = id.to_string(),
            ["S", name, tree, files, b64] => {
                if fetched.skills.iter().any(|c| c.name == *name) {
                    continue;
                }
                let bytes = base64::engine::general_purpose::STANDARD.decode(b64).unwrap_or_default();
                let content = String::from_utf8_lossy(&bytes).into_owned();
                let fm = skill::parse_frontmatter(&content);
                fetched.skills.push(Candidate {
                    name: name.to_string(),
                    description: fm.as_ref().and_then(|f| f.description.clone()),
                    tree: tree.to_string(),
                    files: files.parse().unwrap_or(0),
                    lints: skill::lint_skill(name, &content, fm.as_ref()),
                    content,
                });
            }
            _ => {}
        }
    }
    if fetched.id.is_empty() {
        bail!("skills CLI produced no output");
    }
    if fetched.skills.is_empty() {
        bail!("{source} contains no skills");
    }
    fetched.skills.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(fetched)
}

#[derive(Debug, Deserialize)]
pub struct ImportItem {
    pub name: String,
    /// Tree of the repo copy this replaces (`None` = must not exist yet).
    pub expected_tree: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct ImportResult {
    pub name: String,
    pub ok: bool,
    pub message: String,
}

/// Copy staged skills into the fleet repo, record their source and set targets
/// (empty = every machine). Does not commit.
pub async fn import(
    cfg: &Config,
    id: &str,
    source: &str,
    items: &[ImportItem],
    targets: &[String],
) -> Result<Vec<ImportResult>> {
    check_source(source)?;
    if id.is_empty() || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        bail!("invalid staging id");
    }
    let f = info(cfg)?;
    let h = host(cfg, &f)?;
    let mut results = Vec::new();
    for item in items {
        let r = import_one(cfg, &f, &h, id, source, item, targets).await;
        results.push(match r {
            Ok(msg) => ImportResult { name: item.name.clone(), ok: true, message: msg },
            Err(e) => ImportResult { name: item.name.clone(), ok: false, message: format!("{e:#}") },
        });
    }
    Ok(results)
}

async fn import_one(
    cfg: &Config,
    f: &FleetInfo,
    h: &Host,
    id: &str,
    source: &str,
    item: &ImportItem,
    targets: &[String],
) -> Result<String> {
    ops::check_skill_name(&item.name)?;
    let script = format!(
        r#"{PRELUDE}{BACKUP_FN}
set -e
w="$H"/{STAGING}/{id}
s=""
for c in "$w/.claude/skills/"{name} "$w/.agents/skills/"{name}; do [ -f "$c/SKILL.md" ] && {{ s=$c; break; }}; done
[ -n "$s" ] || {{ echo "staged copy is gone; fetch the source again" >&2; exit 1; }}
up=$(tree "$s")
d="$H"/{repo}/{name}
cur=""; [ -d "$d" ] && cur=$(tree "$d")
if [ "$cur" != {exp} ]; then echo "CONFLICT $cur" >&2; exit {conflict}; fi
mkdir -p "$(dirname "$d")"
tmp="$d.hm-tmp.$$"; rm -rf "$tmp"; cp -R "$s" "$tmp"
find "$tmp" -name '.*' -mindepth 1 -prune -exec rm -rf {{}} + 2>/dev/null || :
if [ -d "$d" ]; then backup "$d"; rm -rf "$d"; fi
mv "$tmp" "$d"
printf 'OK\t%s\n' "$up"
"#,
        id = sq(id),
        name = sq(&item.name),
        repo = sq(&f.skills_rel),
        exp = sq(item.expected_tree.as_deref().unwrap_or("")),
        conflict = crate::host::CONFLICT_EXIT,
    );
    // The OK line carries the upstream (staged) tree, recorded as `source_tree`.
    let up = match ops::run_write(h, &script).await? {
        WriteOutcome::Conflict { .. } => bail!("the repo copy changed since the last scan; rescan and try again"),
        WriteOutcome::Ok { sha, .. } => sha,
    };
    let (current, sha) = ops::read_skill_md(cfg, &f.machine, FLEET, &item.name).await?;
    let mut next = skill::with_targets(&current, targets).context("SKILL.md has no frontmatter")?;
    next = skill::with_meta(&next, "source", Some(source)).context("SKILL.md has no frontmatter")?;
    next = skill::with_meta(&next, "source_tree", Some(&up)).context("SKILL.md has no frontmatter")?;
    if next != current
        && let WriteOutcome::Conflict { .. } = ops::write_skill_md(cfg, &f.machine, FLEET, &item.name, &next, Some(&sha)).await? {
            bail!("SKILL.md changed while importing");
        }
    Ok(if item.expected_tree.is_some() { "updated".into() } else { "added".into() })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_find_output() {
        let raw = "\u{1b}[38;5;102mInstall with\u{1b}[0m npx skills add <owner/repo@skill>\n\n\
                   \u{1b}[38;5;145mvercel-labs/agent-skills@vercel-react-best-practices\u{1b}[0m \u{1b}[36m964.4K installs\u{1b}[0m\n\
                   \u{1b}[38;5;102m└ https://skills.sh/vercel-labs/agent-skills/vercel-react-best-practices\u{1b}[0m\n\
                   google-labs-code/stitch-skills@react:components 50.4K installs\n";
        let hits = parse_find(&strip_ansi(raw));
        assert_eq!(hits.len(), 2);
        assert_eq!(hits[0].source, "vercel-labs/agent-skills");
        assert_eq!(hits[0].skill, "vercel-react-best-practices");
        assert_eq!(hits[0].installs, "964.4K");
        assert!(hits[0].url.as_deref().unwrap().starts_with("https://skills.sh/"));
        assert_eq!(hits[1].skill, "react:components");
        assert!(hits[1].url.is_none());
    }

    #[test]
    fn rejects_flag_like_sources() {
        assert!(check_source("--global").is_err());
        assert!(check_source("a b").is_err());
        assert!(check_source("owner/repo").is_ok());
        assert!(check_source("https://github.com/o/r").is_ok());
    }
}
