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
use crate::scan::{Inventory, SkillCopy};
use crate::skill;
use anyhow::{Context, Result, bail};
use base64::Engine;
use futures::stream::{self, StreamExt};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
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

#[derive(Debug, Serialize, Clone)]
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
    check_staging_id(id)?;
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

// ---------------------------------------------------------------------------
// Upstream updates
// ---------------------------------------------------------------------------

#[derive(Debug, Serialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum UpstreamStatus {
    /// The source still has the version recorded at install time.
    Current,
    /// The source has a different version.
    Update,
    /// The source no longer has a skill with this name.
    Missing,
    /// Fetching the source failed.
    Error,
}

/// A repo skill with a recorded source, compared with that source as it is now.
#[derive(Debug, Serialize, Clone)]
pub struct Outdated {
    pub name: String,
    pub source: String,
    pub status: UpstreamStatus,
    /// Tree of the repo copy, the `expected_tree` for [`import`].
    pub repo_tree: String,
    /// Machines the repo copy targets (empty = every machine), kept on update.
    pub targets: Vec<String>,
    /// Staging folder holding the fetched source, for [`import`].
    pub staging: Option<String>,
    /// The upstream copy as fetched.
    pub upstream: Option<Candidate>,
    pub message: Option<String>,
}

/// Repo skills that record where they were installed from (`metadata.source`).
pub fn tracked<'a>(cfg: &Config, invs: &'a [Inventory]) -> Result<Vec<&'a SkillCopy>> {
    let f = info(cfg)?;
    let inv = invs
        .iter()
        .find(|i| i.machine == f.machine)
        .with_context(|| format!("fleet machine {} was not scanned", f.machine))?;
    Ok(inv
        .skills
        .iter()
        .filter(|s| s.location == FLEET && s.frontmatter.as_ref().is_some_and(|fm| fm.source.is_some()))
        .collect())
}

/// Fetch every source the given repo skills came from (each source once) and compare.
pub async fn outdated(cfg: &Config, skills: &[&SkillCopy]) -> Vec<Outdated> {
    let mut by_source: BTreeMap<String, Vec<&SkillCopy>> = BTreeMap::new();
    for s in skills {
        if let Some(src) = s.frontmatter.as_ref().and_then(|fm| fm.source.clone()) {
            by_source.entry(src).or_default().push(s);
        }
    }
    let fetches = stream::iter(by_source.keys().cloned())
        .map(|src| async move {
            let r = fetch(cfg, &src).await;
            (src, r)
        })
        .buffer_unordered(4)
        .collect::<Vec<_>>()
        .await;
    let mut out = Vec::new();
    for (src, fetched) in fetches {
        for s in &by_source[&src] {
            out.push(compare(s, &src, &fetched));
        }
    }
    out.sort_by(|a, b| a.name.cmp(&b.name));
    out
}

fn compare(s: &SkillCopy, source: &str, fetched: &Result<Fetched>) -> Outdated {
    let fm = s.frontmatter.as_ref();
    let mut o = Outdated {
        name: s.name.clone(),
        source: source.to_string(),
        status: UpstreamStatus::Error,
        repo_tree: s.tree_sha.clone(),
        targets: fm.and_then(|f| f.machines.clone()).unwrap_or_default(),
        staging: None,
        upstream: None,
        message: None,
    };
    match fetched {
        Err(e) => o.message = Some(format!("{e:#}")),
        Ok(f) => match f.skills.iter().find(|c| c.name == s.name) {
            None => {
                o.status = UpstreamStatus::Missing;
                o.message = Some(format!("{source} no longer has a skill named {}", s.name));
            }
            Some(c) => {
                let recorded = fm.and_then(|f| f.source_tree.as_deref());
                o.status = if recorded == Some(c.tree.as_str()) { UpstreamStatus::Current } else { UpstreamStatus::Update };
                o.staging = Some(f.id.clone());
                o.upstream = Some(c.clone());
            }
        },
    }
    o
}

#[derive(Debug, Serialize)]
pub struct Attached {
    /// The repo copy is identical to the upstream copy, so it counts as up to date.
    /// Otherwise the next check offers the upstream version as an update.
    pub matches: bool,
}

/// Record `source` as the origin of a skill that is already in the repo, without
/// changing its files. Takes a staging folder from [`fetch`] of that source. Does not commit.
/// With `write = false` it only compares.
pub async fn attach(cfg: &Config, name: &str, source: &str, id: &str, write: bool) -> Result<Attached> {
    check_source(source)?;
    check_staging_id(id)?;
    ops::check_skill_name(name)?;
    let f = info(cfg)?;
    // The repo SKILL.md is compared and written from this one read, so an edit made
    // after it makes the guarded write conflict instead of being stamped as upstream.
    let (current, sha) = ops::read_skill_md(cfg, &f.machine, FLEET, name)
        .await
        .with_context(|| format!("{name} is not in the fleet repo"))?;
    let script = format!(
        r#"{PRELUDE}
set -e
w="$H"/{STAGING}/{id}
s=""
[ -d "$w" ] || {{ echo "staged copy is gone; fetch the source again" >&2; exit 1; }}
for c in "$w/.claude/skills/"{name} "$w/.agents/skills/"{name}; do [ -f "$c/SKILL.md" ] && {{ s=$c; break; }}; done
[ -n "$s" ] || {{ echo "the source has no skill named "{name} >&2; exit 1; }}
d="$H"/{repo}/{name}
[ -f "$d/SKILL.md" ] || {{ echo {name}" is not in the fleet repo" >&2; exit 1; }}
# Everything but SKILL.md by hash; the SKILL.md files themselves are compared without our metadata.
rest() {{ (cd "$1" && find . -type f ! -path '*/.*' ! -path ./SKILL.md -exec $SHA {{}} + | LC_ALL=C sort -k2 | sha); }}
printf 'T\t%s\t%s\t%s\t%s\n' "$(tree "$s")" "$(rest "$s")" "$(rest "$d")" "$(b64 < "$s/SKILL.md")"
"#,
        id = sq(id),
        name = sq(name),
        repo = sq(&f.skills_rel),
    );
    let out = match host(cfg, &f)?.run(&script, Duration::from_secs(30)).await {
        Ok(out) => String::from_utf8_lossy(&out).into_owned(),
        Err(e) => match e.downcast_ref::<crate::host::ScriptError>() {
            Some(se) => bail!("{}", se.stderr.trim()),
            None => return Err(e),
        },
    };
    let fields: Vec<&str> = out.lines().find_map(|l| l.strip_prefix("T\t")).unwrap_or_default().split('\t').collect();
    let [up, up_rest, cur_rest, up_md] = fields.as_slice() else {
        bail!("could not compare with the source");
    };
    let up_md = base64::engine::general_purpose::STANDARD.decode(up_md).unwrap_or_default();
    let matches = up_rest == cur_rest
        && skill::without_app_meta(&String::from_utf8_lossy(&up_md)) == skill::without_app_meta(&current);
    let up = *up;
    if !write {
        return Ok(Attached { matches });
    }
    let mut next = skill::with_meta(&current, "source", Some(source.trim())).context("SKILL.md has no frontmatter")?;
    next = skill::with_meta(&next, "source_tree", matches.then_some(up)).context("SKILL.md has no frontmatter")?;
    // The line-based rewrite only understands a block `metadata:` mapping; refuse
    // anything else (e.g. inline `metadata: {..}`) rather than write a broken file.
    let (before, after) = (skill::parse_frontmatter(&current), skill::parse_frontmatter(&next));
    let readable = after.as_ref().is_some_and(|a| {
        a.error.is_none()
            && a.source.as_deref() == Some(source.trim())
            && a.machines == before.as_ref().and_then(|b| b.machines.clone())
    });
    if !readable {
        bail!("cannot record the source: write `metadata:` in {name}/SKILL.md as an indented block, then try again");
    }
    if next != current
        && let WriteOutcome::Conflict { .. } = ops::write_skill_md(cfg, &f.machine, FLEET, name, &next, Some(&sha)).await?
    {
        bail!("SKILL.md changed while recording the source; rescan and try again");
    }
    Ok(Attached { matches })
}

fn check_staging_id(id: &str) -> Result<()> {
    if id.is_empty() || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        bail!("invalid staging id");
    }
    Ok(())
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
