//! Write operations. Every write:
//!
//! 1. only targets a known harness location (paths are built here, never taken from the UI),
//! 2. checks the target still has the hash the UI last saw (optimistic concurrency),
//! 3. backs the old version up to `~/.local/state/harness-manager/backups/<timestamp>/` on
//!    the target machine (only the newest 10 backups are kept), and
//! 4. replaces the file/folder via a temp copy + rename, writing through symlinks.

use crate::config::Config;
use crate::harness::{self, Location, LocationKind};
use crate::host::{CONFLICT_EXIT, Host, PRELUDE, ScriptError, sq};
use anyhow::{Context, Result, bail};
use base64::Engine;
use serde::{Deserialize, Serialize};
use std::time::Duration;

/// Inactivity limit for each script (see `Host::run`): a transfer may take longer than
/// this as long as bytes keep moving.
pub(crate) const TIMEOUT: Duration = Duration::from_secs(60);

#[derive(Debug, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum WriteOutcome {
    Ok { sha: String, backup: Option<String> },
    /// The target changed since it was scanned; nothing was written.
    Conflict { current: String },
}

pub(crate) fn location(cfg: &Config, machine: &str, id: &str, kind: LocationKind) -> Result<Location> {
    let loc = harness::locations_for(cfg, machine)
        .into_iter()
        .find(|l| l.id == id)
        .with_context(|| format!("unknown location `{id}` on {machine}"))?;
    if loc.kind != kind {
        bail!("location `{id}` is not a {kind:?} location");
    }
    Ok(loc)
}

pub(crate) fn check_skill_name(name: &str) -> Result<()> {
    if name.is_empty()
        || name.starts_with('.')
        || name.contains('/')
        || name.contains('\0')
        || name.contains('\n')
    {
        bail!("invalid skill name `{name}`");
    }
    Ok(())
}

pub(crate) fn heredoc_b64(data: &[u8]) -> String {
    let enc = base64::engine::general_purpose::STANDARD.encode(data);
    let mut out = String::with_capacity(enc.len() + enc.len() / 76 + 1);
    for chunk in enc.as_bytes().chunks(76) {
        out.push_str(std::str::from_utf8(chunk).unwrap());
        out.push('\n');
    }
    out
}

/// Deploy stamp: a dotfile in a deployed skill folder holding the tree hash of the
/// repo version written there. Dotfiles are left out of tree hashes and copies, so the
/// stamp never changes a copy's hash or travels back into the repo.
pub const STAMP: &str = ".hm-deployed";

/// Where deploy stamps of instruction files live, relative to `$HOME`: one file per
/// location id holding the sha of the repo version written there. A single file cannot
/// carry a stamp beside it the way a skill folder does.
pub const INSTRUCTIONS_STAMPS: &str = ".local/state/harness-manager/deployed";

/// Shell `backup <path>`: copy it into this run's backup folder (names sort by time), then
/// delete all but the newest 10 folders (`tail -n +11`; `head -n -10` is not portable to macOS).
pub(crate) const BACKUP_FN: &str = r#"
BKR="$H/.local/state/harness-manager/backups"
BK="$BKR/$(date +%Y%m%dT%H%M%S)-$$"
prune_backups() { ls -1 "$BKR" | sort -r | tail -n +11 | while read -r d; do [ "$BKR/$d" = "$BK" ] || { chmod -R u+w "$BKR/$d"; rm -rf "$BKR/$d"; } 2>/dev/null; done; return 0; }
backup() { mkdir -p "$BK$(dirname "$1")" && cp -pR "$1" "$BK$1" && printf 'BACKUP\t%s\n' "$BK$1" && prune_backups; }
"#;

fn parse_outcome(out: Vec<u8>) -> WriteOutcome {
    let text = String::from_utf8_lossy(&out);
    let mut sha = String::new();
    let mut backup = None;
    for line in text.lines() {
        if let Some(s) = line.strip_prefix("OK\t") {
            sha = s.to_string();
        } else if let Some(b) = line.strip_prefix("BACKUP\t") {
            backup = Some(b.to_string());
        }
    }
    WriteOutcome::Ok { sha, backup }
}

pub(crate) async fn run_write(host: &Host, script: &str) -> Result<WriteOutcome> {
    match host.run(script, TIMEOUT).await {
        Ok(out) => Ok(parse_outcome(out)),
        Err(e) => match e.downcast_ref::<ScriptError>() {
            Some(se) if se.code == Some(CONFLICT_EXIT) => Ok(WriteOutcome::Conflict {
                current: se.stderr.trim().trim_start_matches("CONFLICT").trim().to_string(),
            }),
            _ => Err(e),
        },
    }
}

/// Replace one file. `expected` is the sha the caller last saw (`None` = file must not exist).
fn write_file_script(path_expr: &str, content: &[u8], expected: Option<&str>) -> String {
    format!(
        r#"{PRELUDE}{BACKUP_FN}
set -e
f={path_expr}
[ -L "$f" ] && f=$(readlink -f "$f")
exp={exp}
cur=""; [ -f "$f" ] && cur=$(sha < "$f")
if [ "$cur" != "$exp" ]; then echo "CONFLICT $cur" >&2; exit {CONFLICT_EXIT}; fi
[ -f "$f" ] && backup "$f"
mkdir -p "$(dirname "$f")"
tmp="$f.hm-tmp.$$"
trap 'rm -f "$tmp"' EXIT; trap 'exit 1' HUP INT TERM
base64 -d > "$tmp" <<'HM_EOF'
{data}HM_EOF
if [ -f "$f" ]; then chmod "$(stat -c %a "$f" 2>/dev/null || stat -f %Lp "$f")" "$tmp" 2>/dev/null || true; fi
mv -f "$tmp" "$f"
printf 'OK\t%s\n' "$(sha < "$f")"
"#,
        exp = sq(expected.unwrap_or("")),
        data = heredoc_b64(content),
    )
}

/// Publish a complete file without replacing anything at the destination.
fn create_file_script(path_expr: &str, content: &[u8]) -> String {
    format!(
        r#"{PRELUDE}
set -e
f={path_expr}
conflict() {{ echo "CONFLICT " >&2; exit {CONFLICT_EXIT}; }}
exists() {{ [ -e "$f" ] || [ -L "$f" ]; }}
if exists; then conflict; fi
dir=$(dirname "$f")
mkdir -p "$dir"
stage=$(mktemp -d "$dir/.hm-create.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT; trap 'exit 1' HUP INT TERM
tmp="$stage/$(basename "$f")"
base64 -d > "$tmp" <<'HM_EOF'
{data}HM_EOF
digest=$(sha < "$tmp")
# Linking into the parent directory fails atomically if that basename already exists.
if ! link_error=$(ln "$tmp" "$dir" 2>&1); then
    if exists; then conflict; fi
    printf '%s\n' "$link_error" >&2
    exit 1
fi
printf 'OK\t%s\n' "$digest"
"#,
        data = heredoc_b64(content),
    )
}

pub async fn write_instructions(
    cfg: &Config,
    machine: &str,
    location_id: &str,
    content: &str,
    expected: Option<&str>,
) -> Result<WriteOutcome> {
    let loc = location(cfg, machine, location_id, LocationKind::Instructions)?;
    let host = Host::for_machine(cfg.machine(machine)?);
    let path = format!("\"$H\"/{}", sq(&loc.home_rel));
    let script = match expected {
        Some(sha) => write_file_script(&path, content.as_bytes(), Some(sha)),
        None => create_file_script(&path, content.as_bytes()),
    };
    run_write(&host, &script).await
}

/// Remove a global instruction file (backed up first). A symlinked file loses only the link.
pub async fn remove_instructions(
    cfg: &Config,
    machine: &str,
    location_id: &str,
    expected: &str,
) -> Result<WriteOutcome> {
    let loc = location(cfg, machine, location_id, LocationKind::Instructions)?;
    let host = Host::for_machine(cfg.machine(machine)?);
    let script = format!(
        r#"{PRELUDE}{BACKUP_FN}
set -e
f="$H"/{rel}
[ -f "$f" ] || {{ echo "CONFLICT " >&2; exit {CONFLICT_EXIT}; }}
cur=$(sha < "$f")
if [ "$cur" != {exp} ]; then echo "CONFLICT $cur" >&2; exit {CONFLICT_EXIT}; fi
if [ -L "$f" ]; then backup "$(readlink -f "$f")"; rm -f "$f"; else backup "$f"; rm -f "$f"; fi
printf 'OK\t\n'
"#,
        rel = sq(&loc.home_rel),
        exp = sq(expected),
    );
    run_write(&host, &script).await
}

/// Read one instructions file as raw bytes, with its hash.
pub async fn read_instructions(cfg: &Config, machine: &str, location_id: &str) -> Result<(Vec<u8>, String)> {
    let loc = location(cfg, machine, location_id, LocationKind::Instructions)?;
    let host = Host::for_machine(cfg.machine(machine)?);
    let script = format!("{PRELUDE}\nset -e\nf=\"$H\"/{}\nsha < \"$f\"\ncat \"$f\"\n", sq(&loc.home_rel));
    let out = host.run(&script, TIMEOUT).await?;
    let nl = out.iter().position(|b| *b == b'\n').context("empty read")?;
    Ok((out[nl + 1..].to_vec(), String::from_utf8_lossy(&out[..nl]).trim().to_string()))
}

/// Copy an instructions file from one machine/location to another. `expected` is the
/// destination's sha as last seen (`None` = it must not exist). Copies of the repo version
/// record it, so a later edit on the machine shows (see [`INSTRUCTIONS_STAMPS`]).
pub async fn sync_instructions(
    cfg: &Config,
    src_machine: &str,
    src_location: &str,
    dst_machine: &str,
    dst_location: &str,
    expected: Option<&str>,
) -> Result<WriteOutcome> {
    if src_machine == dst_machine && src_location == dst_location {
        bail!("source and destination are the same");
    }
    let (content, src_sha) = read_instructions(cfg, src_machine, src_location).await.context("reading source file")?;
    let dst = location(cfg, dst_machine, dst_location, LocationKind::Instructions)?;
    let host = Host::for_machine(cfg.machine(dst_machine)?);
    let path = format!("\"$H\"/{}", sq(&dst.home_rel));
    let script = match expected {
        Some(sha) => write_file_script(&path, &content, Some(sha)),
        None => create_file_script(&path, &content),
    };
    let out = run_write(&host, &script).await?;
    if src_location == harness::FLEET_AGENTS && !harness::is_fleet(dst_location) && matches!(out, WriteOutcome::Ok { .. }) {
        stamp_instructions(cfg, dst_machine, &[(dst_location.to_string(), src_sha)]).await?;
    }
    Ok(out)
}

/// Record `sha` as the deployed version of instruction files that still have exactly that
/// content (others are left alone). Items: (location id, sha). Returns how many were written.
pub async fn stamp_instructions(cfg: &Config, machine: &str, items: &[(String, String)]) -> Result<usize> {
    let mut body = String::new();
    for (loc_id, sha) in items {
        let loc = location(cfg, machine, loc_id, LocationKind::Instructions)?;
        body.push_str(&format!(
            "f=\"$H\"/{rel}; [ -L \"$f\" ] && f=$(readlink -f \"$f\")\n\
             if [ -f \"$f\" ] && [ \"$(sha < \"$f\")\" = {sha} ]; then mkdir -p \"$H\"/{dir} && printf '%s\\n' {sha} > \"$H\"/{dir}/{id} && echo STAMPED; fi\n",
            rel = sq(&loc.home_rel),
            dir = sq(INSTRUCTIONS_STAMPS),
            id = sq(&loc.id),
            sha = sq(sha),
        ));
    }
    if body.is_empty() {
        return Ok(0);
    }
    let host = Host::for_machine(cfg.machine(machine)?);
    let out = host.run(&format!("{PRELUDE}\n{body}exit 0\n"), TIMEOUT).await?;
    Ok(String::from_utf8_lossy(&out).lines().filter(|l| *l == "STAMPED").count())
}

pub async fn write_skill_md(
    cfg: &Config,
    machine: &str,
    location_id: &str,
    skill: &str,
    content: &str,
    expected: Option<&str>,
) -> Result<WriteOutcome> {
    check_skill_name(skill)?;
    let loc = location(cfg, machine, location_id, LocationKind::SkillsDir)?;
    let host = Host::for_machine(cfg.machine(machine)?);
    let path = format!("\"$H\"/{}/{}/SKILL.md", sq(&loc.home_rel), sq(skill));
    run_write(&host, &write_file_script(&path, content.as_bytes(), expected)).await
}

/// Where a new skill goes.
#[derive(Debug, Clone, Deserialize)]
pub struct NewTarget {
    pub machine: String,
    pub location: String,
}

#[derive(Debug, Serialize)]
pub struct CreateResult {
    pub machine: String,
    pub location: String,
    pub ok: bool,
    pub message: String,
}

/// Create a new skill in each target. A target that already has the skill is left alone
/// and reported, so one clash never blocks the others.
pub async fn create_skill(
    cfg: &Config,
    name: &str,
    description: &str,
    body: &str,
    targets: &[NewTarget],
) -> Result<Vec<CreateResult>> {
    let content = crate::skill::render_new(name, description, body).map_err(anyhow::Error::msg)?;
    if targets.is_empty() {
        bail!("choose at least one folder to install the skill in");
    }
    let results = futures::future::join_all(targets.iter().map(|t| async {
        let outcome = write_skill_md(cfg, &t.machine, &t.location, name, &content, None).await;
        let (ok, message) = match outcome {
            Ok(WriteOutcome::Ok { .. }) => (true, "created".to_string()),
            Ok(WriteOutcome::Conflict { .. }) => (false, "a skill with this name already exists there".to_string()),
            Err(e) => (false, format!("{e:#}")),
        };
        CreateResult { machine: t.machine.clone(), location: t.location.clone(), ok, message }
    }))
    .await;
    Ok(results)
}

/// Copy a whole skill folder from one machine/location to another.
/// `expected_tree` is the destination's tree hash as last seen (`None` = must not exist).
pub async fn sync_skill(
    cfg: &Config,
    src_machine: &str,
    src_location: &str,
    skill: &str,
    dst_machine: &str,
    dst_location: &str,
    expected_tree: Option<&str>,
) -> Result<WriteOutcome> {
    check_skill_name(skill)?;
    let src_loc = location(cfg, src_machine, src_location, LocationKind::SkillsDir)?;
    let dst_loc = location(cfg, dst_machine, dst_location, LocationKind::SkillsDir)?;
    if src_machine == dst_machine && src_location == dst_location {
        bail!("source and destination are the same");
    }

    let src_host = Host::for_machine(cfg.machine(src_machine)?);
    let pack = format!(
        r#"{PRELUDE}
set -e
d="$H"/{rel}/{name}
[ -f "$d/SKILL.md" ] || {{ echo "no such skill: $d" >&2; exit 1; }}
tar czf - -C "$d" --exclude='./.*' . | b64
"#,
        rel = sq(&src_loc.home_rel),
        name = sq(skill),
    );
    let archive_b64 = src_host.run(&pack, TIMEOUT).await.context("packing source skill")?;
    let archive = base64::engine::general_purpose::STANDARD
        .decode(String::from_utf8_lossy(&archive_b64).trim())
        .context("decoding archive")?;

    let dst_host = Host::for_machine(cfg.machine(dst_machine)?);
    let unpack = format!(
        r#"{PRELUDE}{BACKUP_FN}
set -e
p="$H"/{rel}
d="$p"/{name}
[ -L "$d" ] && d=$(readlink -f "$d")
exp={exp}
cur=""; [ -d "$d" ] && cur=$(tree "$d")
if [ "$cur" != "$exp" ]; then echo "CONFLICT $cur" >&2; exit {CONFLICT_EXIT}; fi
mkdir -p "$(dirname "$d")"
tmp="$d.hm-tmp.$$"
trap 'rm -rf "$tmp"' EXIT; trap 'exit 1' HUP INT TERM
mkdir -p "$tmp"
base64 -d <<'HM_EOF' | tar xzf - -C "$tmp"
{data}HM_EOF
if [ -d "$d" ]; then backup "$d"; rm -rf "$d"; fi
mv "$tmp" "$d"
t=$(tree "$d")
[ {stamp} = 1 ] && printf '%s\n' "$t" > "$d"/{STAMP}
printf 'OK\t%s\n' "$t"
"#,
        rel = sq(&dst_loc.home_rel),
        name = sq(skill),
        exp = sq(expected_tree.unwrap_or("")),
        data = heredoc_b64(&archive),
        // Copies of the repo version record it, so a later edit on the machine shows.
        stamp = if src_location == harness::FLEET && dst_location != harness::FLEET { 1 } else { 0 },
    );
    run_write(&dst_host, &unpack).await
}

/// Record `tree` as the deployed version of skills on one machine, for copies that
/// still have exactly that tree (others are left alone). One round trip per machine.
/// Items: (location id, skill, tree). Returns how many stamps were written.
pub async fn stamp_skills(cfg: &Config, machine: &str, items: &[(String, String, String)]) -> Result<usize> {
    let mut body = String::new();
    for (loc_id, skill, tree) in items {
        check_skill_name(skill)?;
        let loc = location(cfg, machine, loc_id, LocationKind::SkillsDir)?;
        body.push_str(&format!(
            "d=\"$H\"/{rel}/{name}; [ -L \"$d\" ] && d=$(readlink -f \"$d\")\n\
             if [ -d \"$d\" ] && [ \"$(tree \"$d\")\" = {t} ]; then printf '%s\\n' {t} > \"$d\"/{STAMP} && echo STAMPED; fi\n",
            rel = sq(&loc.home_rel),
            name = sq(skill),
            t = sq(tree),
        ));
    }
    if body.is_empty() {
        return Ok(0);
    }
    let host = Host::for_machine(cfg.machine(machine)?);
    let out = host.run(&format!("{PRELUDE}\n{body}exit 0\n"), TIMEOUT).await?;
    Ok(String::from_utf8_lossy(&out).lines().filter(|l| *l == "STAMPED").count())
}

/// Remove a skill folder (backed up first). A symlinked folder loses only the link.
pub async fn remove_skill(
    cfg: &Config,
    machine: &str,
    location_id: &str,
    skill: &str,
    expected_tree: &str,
) -> Result<WriteOutcome> {
    check_skill_name(skill)?;
    let loc = location(cfg, machine, location_id, LocationKind::SkillsDir)?;
    let host = Host::for_machine(cfg.machine(machine)?);
    let script = format!(
        r#"{PRELUDE}{BACKUP_FN}
set -e
d="$H"/{rel}/{name}
[ -e "$d" ] || {{ echo "CONFLICT " >&2; exit {CONFLICT_EXIT}; }}
cur=$(tree "$d")
if [ "$cur" != {exp} ]; then echo "CONFLICT $cur" >&2; exit {CONFLICT_EXIT}; fi
if [ -L "$d" ]; then backup "$(readlink -f "$d")"; rm -f "$d"; else backup "$d"; rm -rf "$d"; fi
printf 'OK\t\n'
"#,
        rel = sq(&loc.home_rel),
        name = sq(skill),
        exp = sq(expected_tree),
    );
    run_write(&host, &script).await
}

/// Read one skill's SKILL.md and its hash.
pub async fn read_skill_md(cfg: &Config, machine: &str, location_id: &str, skill: &str) -> Result<(String, String)> {
    check_skill_name(skill)?;
    let loc = location(cfg, machine, location_id, LocationKind::SkillsDir)?;
    let host = Host::for_machine(cfg.machine(machine)?);
    let script = format!(
        "{PRELUDE}\nset -e\nf=\"$H\"/{}/{}/SKILL.md\nsha < \"$f\"\ncat \"$f\"\n",
        sq(&loc.home_rel),
        sq(skill)
    );
    let out = String::from_utf8_lossy(&host.run(&script, TIMEOUT).await?).into_owned();
    let (sha, content) = out.split_once('\n').context("empty read")?;
    Ok((content.to_string(), sha.to_string()))
}

#[derive(Debug, Serialize)]
pub struct SkillFile {
    pub path: String,
    pub size: u64,
    /// Text content for small UTF-8 files; `None` for binaries or large files.
    pub content: Option<String>,
}

/// List the files of one skill folder, with contents of small text files.
pub async fn skill_files(
    cfg: &Config,
    machine: &str,
    location_id: &str,
    skill: &str,
) -> Result<Vec<SkillFile>> {
    check_skill_name(skill)?;
    let loc = location(cfg, machine, location_id, LocationKind::SkillsDir)?;
    let host = Host::for_machine(cfg.machine(machine)?);
    let script = format!(
        r#"{PRELUDE}
d="$H"/{rel}/{name}
cd "$d" || exit 1
find . -type f ! -path '*/.*' | LC_ALL=C sort | while IFS= read -r f; do
  n=$(sz "$f")
  if [ "$n" -le 262144 ]; then printf '%s\t%s\t%s\n' "$f" "$n" "$(b64 < "$f")"; else printf '%s\t%s\t\n' "$f" "$n"; fi
done
"#,
        rel = sq(&loc.home_rel),
        name = sq(skill),
    );
    let out = host.run(&script, TIMEOUT).await?;
    let text = String::from_utf8_lossy(&out);
    Ok(text
        .lines()
        .filter_map(|l| {
            let mut it = l.splitn(3, '\t');
            let path = it.next()?.trim_start_matches("./").to_string();
            let size = it.next()?.parse().ok()?;
            let b64 = it.next().unwrap_or("");
            let content = (!b64.is_empty())
                .then(|| base64::engine::general_purpose::STANDARD.decode(b64).ok())
                .flatten()
                .and_then(|b| String::from_utf8(b).ok());
            Some(SkillFile { path, size, content })
        })
        .collect())
}
