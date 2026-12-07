//! Skill stacks: several skills packed into one `.skillstack` file, to hand to someone else.
//!
//! The file is JSON: every file of every skill, base64-encoded, with its executable bit.
//! It is read-only data on the receiving side: paths are checked before anything is
//! written, and installing goes through the same hash check, backup and temp-folder
//! rename as every other write.

use crate::config::Config;
use crate::harness::LocationKind;
use crate::host::{CONFLICT_EXIT, Host, PRELUDE, sq};
use crate::ops::{self, BACKUP_FN, TIMEOUT, WriteOutcome};
use crate::skill;
use anyhow::{Context, Result, bail};
use base64::Engine;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;

pub const FORMAT: &str = "harness-manager/skill-stack";
pub const VERSION: u32 = 1;
pub const EXTENSION: &str = "skillstack";
/// Decoded size limit for a whole stack (and for each skill).
const MAX_BYTES: usize = 64 << 20;
/// Size limit for the stack file itself: base64 of `MAX_BYTES`, plus room for the JSON.
pub const MAX_FILE_BYTES: usize = MAX_BYTES / 3 * 4 + (8 << 20);
const MAX_FILES: usize = 5000;
/// Folder depth inside a skill; bounds the work of checking names for case collisions.
const MAX_DEPTH: usize = 32;
/// SSH sessions in flight at once (sshd allows 10 per connection by default).
const PARALLEL: usize = 4;

#[derive(Debug, Serialize, Deserialize)]
pub struct Stack {
    pub format: String,
    pub version: u32,
    pub name: String,
    #[serde(default)]
    pub note: String,
    pub skills: Vec<StackSkill>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct StackSkill {
    pub name: String,
    pub files: Vec<StackFile>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct StackFile {
    /// Relative to the skill folder, `/`-separated.
    pub path: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub exec: bool,
    /// File contents, base64.
    pub data: String,
}

/// A file path inside a skill folder: relative, no `.`/`..`, no hidden parts (which
/// `tree` ignores), and nothing the scripts or the hash listing cannot carry.
fn check_path(p: &str) -> Result<()> {
    let bad = p.is_empty()
        || p.len() > 1024
        || p.starts_with('/')
        || p.chars().any(|c| c.is_control() || c == '\\')
        || p.split('/')
            .any(|part| part.is_empty() || part.starts_with('.'));
    if bad {
        bail!("invalid file path {p:?}");
    }
    if p.split('/').count() > MAX_DEPTH {
        bail!("{p} is nested more than {MAX_DEPTH} folders deep");
    }
    Ok(())
}

/// A skill with its files decoded and checked.
pub struct Decoded {
    pub name: String,
    pub files: Vec<(String, bool, Vec<u8>)>,
}

impl Decoded {
    /// Same hash as the shell `tree` helper: sha256 of `sha256sum`'s listing sorted by path.
    pub fn tree(&self) -> String {
        let mut lines: Vec<(String, String)> = self
            .files
            .iter()
            .map(|(p, _, data)| (format!("./{p}"), hex(&Sha256::digest(data))))
            .collect();
        lines.sort();
        let listing: String = lines.iter().map(|(p, h)| format!("{h}  {p}\n")).collect();
        hex(&Sha256::digest(listing.as_bytes()))
    }

    pub fn skill_md(&self) -> String {
        let md = self
            .files
            .iter()
            .find(|(p, _, _)| p == "SKILL.md")
            .map(|(_, _, d)| d.as_slice());
        String::from_utf8_lossy(md.unwrap_or_default()).into_owned()
    }

    fn bytes(&self) -> usize {
        self.files.iter().map(|(_, _, d)| d.len()).sum()
    }
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Parse and check a stack file. Nothing in it is trusted until this passes.
pub fn decode(content: &str) -> Result<(Stack, Vec<Decoded>)> {
    if content.len() > MAX_FILE_BYTES {
        bail!("the stack is too large");
    }
    let stack: Stack = serde_json::from_str(content).context("not a skill stack file")?;
    if stack.format != FORMAT {
        bail!("not a skill stack file");
    }
    if stack.version != VERSION {
        bail!(
            "stack format version {} is not supported; update Harness Manager",
            stack.version
        );
    }
    if stack.skills.is_empty() {
        bail!("the stack has no skills");
    }
    let b64 = base64::engine::general_purpose::STANDARD;
    let mut names = HashSet::new();
    let (mut total, mut count, mut decoded) = (0, 0, 0);
    // Case-insensitive file systems (macOS, Windows) would fold two names into one: keep
    // the first spelling of every skill, folder and file name, compared without case.
    // A tree of (parent node, lowercase name) -> (node, first spelling), so memory grows
    // with the number of names, not with the length of every path prefix.
    let mut folded: HashMap<(usize, String), (usize, String)> = HashMap::new();
    let mut fold = |parent: usize, part: &str| -> std::result::Result<usize, String> {
        let next = folded.len() + 1;
        let (id, first) = folded
            .entry((parent, part.to_lowercase()))
            .or_insert_with(|| (next, part.to_string()));
        if first != part {
            return Err(first.clone());
        }
        Ok(*id)
    };
    let mut out = Vec::new();
    for s in &stack.skills {
        ops::check_skill_name(&s.name)?;
        if s.name.chars().any(|c| c.is_control()) {
            bail!("invalid skill name {:?}", s.name);
        }
        if !names.insert(s.name.as_str()) {
            bail!("skill {} appears twice", s.name);
        }
        let root = fold(0, &s.name)
            .map_err(|prev| anyhow::anyhow!("skill {} differs from {prev} only in case", s.name))?;
        let mut paths = HashSet::new();
        let mut files = Vec::new();
        for f in &s.files {
            check_path(&f.path).with_context(|| format!("in skill {}", s.name))?;
            if !paths.insert(f.path.as_str()) {
                bail!("{}: {} appears twice", s.name, f.path);
            }
            let mut node = root;
            for part in f.path.split('/') {
                node = fold(node, part).map_err(|prev| {
                    anyhow::anyhow!("{}: {} differs from {prev} only in case", s.name, f.path)
                })?;
            }
            // Check the size before decoding anything.
            total += f.data.len() / 4 * 3;
            count += 1;
            if total > MAX_BYTES + 3 * MAX_FILES || count > MAX_FILES {
                bail!("the stack is too large");
            }
            let data = b64
                .decode(&f.data)
                .with_context(|| format!("{}: {} is not valid base64", s.name, f.path))?;
            decoded += data.len();
            if decoded > MAX_BYTES {
                bail!("the stack is too large");
            }
            files.push((f.path.clone(), f.exec, data));
        }
        // A path cannot be both a file and a folder.
        for p in &paths {
            let mut prefix = String::new();
            for part in p.split('/') {
                if !prefix.is_empty() && paths.contains(prefix.as_str()) {
                    bail!("{}: {prefix} is both a file and a folder", s.name);
                }
                if !prefix.is_empty() {
                    prefix.push('/');
                }
                prefix.push_str(part);
            }
        }
        if !paths.contains("SKILL.md") {
            bail!("{} has no SKILL.md", s.name);
        }
        out.push(Decoded {
            name: s.name.clone(),
            files,
        });
    }
    Ok((stack, out))
}

/* ---------------- export ---------------- */

#[derive(Debug, Deserialize)]
pub struct ExportItem {
    pub machine: String,
    pub location: String,
    pub skill: String,
}

#[derive(Debug, Serialize)]
pub struct Exported {
    pub path: String,
    pub bytes: u64,
}

/// Where a stack is saved unless the user picks another path: Downloads, else home.
pub fn default_path(name: &str) -> String {
    let dir = dirs::download_dir()
        .or_else(dirs::home_dir)
        .unwrap_or_else(|| PathBuf::from("."));
    let file = format!("{}.{EXTENSION}", file_stem(name));
    let full = dir.join(file);
    match dirs::home_dir().and_then(|h| {
        full.strip_prefix(h)
            .ok()
            .map(|r| format!("~/{}", r.display()))
    }) {
        Some(short) => short,
        None => full.display().to_string(),
    }
}

fn file_stem(name: &str) -> String {
    let s: String = name
        .trim()
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '-'
            }
        })
        .collect();
    let s = s.trim_matches('-').to_string();
    if s.is_empty() { "skills".into() } else { s }
}

pub fn expand(path: &str) -> Result<PathBuf> {
    let p = path.trim();
    if p.is_empty() {
        bail!("choose where to save the stack");
    }
    let p = match p.strip_prefix("~/") {
        Some(rest) => dirs::home_dir().context("no home folder")?.join(rest),
        None => PathBuf::from(p),
    };
    if !p.is_absolute() {
        bail!("use a full path, e.g. ~/Downloads/skills.{EXTENSION}");
    }
    Ok(p)
}

/// Read every file of one skill folder.
async fn pack(cfg: &Config, item: &ExportItem) -> Result<Decoded> {
    ops::check_skill_name(&item.skill)?;
    let loc = ops::location(cfg, &item.machine, &item.location, LocationKind::SkillsDir)?;
    let host = Host::for_machine(cfg.machine(&item.machine)?);
    let script = format!(
        r#"{PRELUDE}
set -e
d="$H"/{rel}/{name}
[ -f "$d/SKILL.md" ] || {{ echo "no such skill: $d" >&2; exit 1; }}
cd "$d"
fail() {{ echo "$1" >&2; exit 1; }}
links=$(find . -type l ! -path '*/.*') || fail "cannot list $d"
[ -z "$links" ] || fail "$(printf '%s' "$links" | head -n 1 | cut -c3-) is a symlink; a stack cannot carry links, so copy the file into the skill instead"
files=$(find . -type f ! -path '*/.*') || fail "cannot list $d"
total=0; count=0
printf '%s\n' "$files" | while IFS= read -r f; do
  [ -n "$f" ] || continue
  count=$((count + 1)); [ "$count" -le {max_files} ] || fail "more than {max_files} files"
  n=$(sz "$f") || fail "cannot read $f"
  total=$((total + n)); [ "$total" -le {max_bytes} ] || fail "larger than {max_mb} MB"
  data=$(base64 < "$f") || fail "cannot read $f"
  x=0; [ -x "$f" ] && x=1
  printf '%s\t%s\t%s\t%s\n' "$f" "$x" "$n" "$(printf '%s' "$data" | tr -d '\n')"
done
"#,
        rel = sq(&loc.home_rel),
        name = sq(&item.skill),
        max_files = MAX_FILES,
        max_bytes = MAX_BYTES,
        max_mb = MAX_BYTES >> 20,
    );
    let out = host
        .run(&script, TIMEOUT)
        .await
        .with_context(|| format!("reading {}", item.skill))?;
    let text = String::from_utf8(out)
        .map_err(|_| anyhow::anyhow!("{}: a file name is not valid UTF-8; rename it to share the skill", item.skill))?;
    let b64 = base64::engine::general_purpose::STANDARD;
    let mut files = Vec::new();
    for line in text.lines() {
        let mut it = line.splitn(4, '\t');
        let (Some(p), Some(x), Some(n), Some(data)) = (it.next(), it.next(), it.next(), it.next()) else {
            bail!("{}: a file name has a tab or newline in it", item.skill);
        };
        let p = p.strip_prefix("./").unwrap_or(p);
        check_path(p).with_context(|| format!("in skill {}", item.skill))?;
        let data = b64.decode(data).context("decoding file")?;
        if n.parse::<usize>().ok() != Some(data.len()) {
            bail!("{}: {p} changed or could not be read completely", item.skill);
        }
        files.push((p.to_string(), x == "1", data));
    }
    Ok(Decoded {
        name: item.skill.clone(),
        files,
    })
}

/// Pack skills into a stack file at `path`. Never overwrites an existing file.
pub async fn export(
    cfg: &Config,
    name: &str,
    note: &str,
    items: &[ExportItem],
    path: &str,
) -> Result<Exported> {
    if name.trim().is_empty() {
        bail!("give the stack a name");
    }
    if items.is_empty() {
        bail!("choose at least one skill");
    }
    let dest = expand(path)?;
    let mut packed: Vec<Decoded> = Vec::new();
    for chunk in items.chunks(PARALLEL) {
        for d in futures::future::join_all(chunk.iter().map(|i| pack(cfg, i))).await {
            packed.push(d?);
        }
        if packed.iter().map(Decoded::bytes).sum::<usize>() > MAX_BYTES {
            bail!("these skills are larger than {} MB together; share fewer at a time", MAX_BYTES >> 20);
        }
    }
    let b64 = base64::engine::general_purpose::STANDARD;
    let stack = Stack {
        format: FORMAT.into(),
        version: VERSION,
        name: name.trim().into(),
        note: note.trim().into(),
        skills: packed
            .into_iter()
            .map(|d| StackSkill {
                name: d.name,
                files: d
                    .files
                    .into_iter()
                    .map(|(path, exec, data)| StackFile {
                        path,
                        exec,
                        data: b64.encode(data),
                    })
                    .collect(),
            })
            .collect(),
    };
    let json = serde_json::to_string_pretty(&stack)? + "\n";
    // The receiver checks the same rules; refuse to write a file they would reject.
    decode(&json)?;
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    // Private to the sender until they choose to send it: it may hold private files.
    let mut f = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&dest)
        .map_err(|e| match e.kind() {
            std::io::ErrorKind::AlreadyExists => {
                anyhow::anyhow!("{} already exists; pick another name", dest.display())
            }
            std::io::ErrorKind::NotFound => anyhow::anyhow!(
                "folder {} does not exist",
                dest.parent().unwrap_or(&dest).display()
            ),
            _ => anyhow::Error::new(e).context(format!("writing {}", dest.display())),
        })?;
    // The file is ours (create_new), so a failed write removes it rather than leave half a stack.
    if let Err(e) = f.write_all(json.as_bytes()).and_then(|_| f.sync_all()) {
        drop(f);
        let _ = std::fs::remove_file(&dest);
        return Err(anyhow::Error::new(e).context(format!("writing {}", dest.display())));
    }
    Ok(Exported {
        path: dest.display().to_string(),
        bytes: json.len() as u64,
    })
}

/* ---------------- preview ---------------- */

#[derive(Debug, Serialize)]
pub struct Preview {
    pub name: String,
    pub note: String,
    pub skills: Vec<PreviewSkill>,
}

#[derive(Debug, Serialize)]
pub struct PreviewSkill {
    pub name: String,
    pub description: Option<String>,
    /// Same hash the scan reports, to compare with installed copies.
    pub tree: String,
    pub files: Vec<String>,
    pub bytes: u64,
    pub content: String,
    pub lints: Vec<String>,
}

pub fn preview(content: &str) -> Result<Preview> {
    let (stack, decoded) = decode(content)?;
    Ok(Preview {
        name: stack.name,
        note: stack.note,
        skills: decoded
            .iter()
            .map(|d| {
                let md = d.skill_md();
                let fm = skill::parse_frontmatter(&md);
                PreviewSkill {
                    name: d.name.clone(),
                    description: fm.as_ref().and_then(|f| f.description.clone()),
                    tree: d.tree(),
                    files: d.files.iter().map(|(p, _, _)| p.clone()).collect(),
                    bytes: d.bytes() as u64,
                    lints: skill::lint_skill(&d.name, &md, fm.as_ref()),
                    content: md,
                }
            })
            .collect(),
    })
}

/* ---------------- install ---------------- */

#[derive(Debug, Deserialize)]
pub struct InstallItem {
    pub skill: String,
    pub machine: String,
    pub location: String,
    /// Tree of the copy this replaces (`None` = must not exist yet).
    pub expected_tree: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct InstallResult {
    pub skill: String,
    pub machine: String,
    pub location: String,
    pub ok: bool,
    pub message: String,
}

/// Stage the files in a fresh temp folder, check them against the stack, then check the
/// destination and swap the folder in. A new install claims the name with `mkdir`, so it
/// never lands inside or on top of something that appeared meanwhile (or a dangling link).
fn install_script(rel: &str, d: &Decoded, expected: Option<&str>) -> String {
    let mut files = String::new();
    for (p, exec, data) in &d.files {
        let f = format!("\"$tmp\"/{}", sq(p));
        files.push_str(&format!(
            "mkdir -p \"$(dirname {f})\"\nbase64 -d > {f} <<'HM_EOF'\n{}HM_EOF\n",
            ops::heredoc_b64(data)
        ));
        if *exec {
            files.push_str(&format!("chmod +x {f}\n"));
        }
    }
    let check = match expected {
        // Anything already there, even a dangling symlink, is a conflict for a new install.
        None => "if [ -e \"$d\" ] || [ -L \"$d\" ]; then conflict exists; fi\n".to_string(),
        Some(exp) => format!(
            "r=$(readlink -f \"$d\")\n[ -L \"$d\" ] && d=\"$r\"\ncur=\"\"; [ -d \"$d\" ] && cur=$(tree \"$d\")\n[ \"$cur\" = {} ] || conflict \"$cur\"\n",
            sq(exp)
        ),
    };
    let publish = match expected {
        // The folder is ours once mkdir succeeds; if filling it fails, remove it so a retry
        // does not see a half-installed skill as a conflict.
        None => r#"mkdir "$d" 2>/dev/null || conflict exists
trap 'rm -rf "$tmp"; [ -n "$ok" ] || rm -rf "$d"' EXIT
(cd "$tmp" && for e in *; do mv "./$e" "$d"/; done)
ok=1
"#,
        // Keep the folder's permissions (mktemp makes it private) and back it up. Then,
        // after the backup, recheck where the chosen folder points, move the old folder
        // aside in one rename and check it is still the copy that was backed up: an edit
        // made meanwhile puts it back and is a conflict. The old folder is deleted only
        // once the new one is in place, so a failed delete never leaves a broken skill.
        Some(_) => r#"[ "$(tree "$d")" = "$cur" ] || conflict changed
chmod "$(stat -c %a "$d" 2>/dev/null || stat -f %Lp "$d")" "$tmp" 2>/dev/null || true
backup "$d"
[ "$(readlink -f "$l")" = "$r" ] || conflict changed
old=$(mktemp -d "$(dirname "$d")/.hm-old.XXXXXX")
mv "$d" "$old/s"
[ "$(tree "$old/s")" = "$cur" ] || { mv "$old/s" "$d"; rmdir "$old"; conflict changed; }
mv "$tmp" "$d" || { mv "$old/s" "$d"; rmdir "$old"; exit 1; }
rm -rf "$old" 2>/dev/null || { chmod -R u+w "$old"; rm -rf "$old"; } 2>/dev/null || true
"#,
    };
    format!(
        r#"{PRELUDE}{BACKUP_FN}
set -e
set -C
conflict() {{ echo "CONFLICT $1" >&2; exit {CONFLICT_EXIT}; }}
l="$H"/{rel}/{name}; d="$l"; ok=""
{check}mkdir -p "$(dirname "$d")"
tmp=$(mktemp -d "$(dirname "$d")/.hm-stack.XXXXXX")
trap 'rm -rf "$tmp"' EXIT
{files}[ "$(tree "$tmp")" = {want} ] || {{ echo "the staged files do not match the stack" >&2; exit 1; }}
{publish}printf 'OK\t%s\n' "$(tree "$d")"
"#,
        rel = sq(rel),
        name = sq(&d.name),
        want = sq(&d.tree()),
    )
}

async fn install_one(
    cfg: &Config,
    decoded: &[Decoded],
    item: &InstallItem,
) -> Result<WriteOutcome> {
    let d = decoded
        .iter()
        .find(|d| d.name == item.skill)
        .with_context(|| format!("{} is not in the stack", item.skill))?;
    let loc = ops::location(cfg, &item.machine, &item.location, LocationKind::SkillsDir)?;
    let host = Host::for_machine(cfg.machine(&item.machine)?);
    ops::run_write(
        &host,
        &install_script(&loc.home_rel, d, item.expected_tree.as_deref()),
    )
    .await
}

/// Install skills from a stack into folders. Each item succeeds or fails on its own.
pub async fn install(
    cfg: &Config,
    content: &str,
    items: &[InstallItem],
) -> Result<Vec<InstallResult>> {
    let (_, decoded) = decode(content)?;
    // Machines in parallel, one write at a time per machine: two folders there can
    // be the same directory (a symlink), and parallel writes to it would race.
    let mut machines: Vec<&str> = Vec::new();
    for item in items {
        if !machines.contains(&item.machine.as_str()) {
            machines.push(&item.machine);
        }
    }
    let done = futures::future::join_all(
        machines
            .iter()
            .map(|m| install_machine(cfg, &decoded, items, m)),
    )
    .await;
    let mut out: Vec<(usize, InstallResult)> = done.into_iter().flatten().collect();
    out.sort_by_key(|(i, _)| *i);
    Ok(out.into_iter().map(|(_, r)| r).collect())
}

async fn install_machine(
    cfg: &Config,
    decoded: &[Decoded],
    items: &[InstallItem],
    machine: &str,
) -> Vec<(usize, InstallResult)> {
    let mut out = Vec::new();
    for (i, item) in items.iter().enumerate() {
        if item.machine == machine {
            out.push((i, install_reported(cfg, decoded, item).await));
        }
    }
    out
}

async fn install_reported(cfg: &Config, decoded: &[Decoded], item: &InstallItem) -> InstallResult {
    let (ok, message) = match install_one(cfg, decoded, item).await {
        Ok(WriteOutcome::Ok { backup, .. }) => (
            true,
            backup.map_or("installed".into(), |b| format!("backed up to {b}")),
        ),
        Ok(WriteOutcome::Conflict { .. }) => (
            false,
            "changed since the last scan, so it was skipped. Rescan and try again.".into(),
        ),
        Err(e) => (false, format!("{e:#}")),
    };
    InstallResult {
        skill: item.skill.clone(),
        machine: item.machine.clone(),
        location: item.location.clone(),
        ok,
        message,
    }
}

/// Open the folder that holds a saved stack in the file manager.
pub fn reveal(path: &str) -> Result<()> {
    let p = expand(path)?;
    if !p.is_file() {
        bail!("{} does not exist", p.display());
    }
    let dir = p.parent().context("no parent folder")?;
    let opener = if cfg!(target_os = "macos") {
        "open"
    } else {
        "xdg-open"
    };
    std::process::Command::new(opener)
        .arg(dir)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .with_context(|| format!("could not run {opener}"))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stack(files: &[(&str, &str)]) -> String {
        let b64 = base64::engine::general_purpose::STANDARD;
        serde_json::json!({
            "format": FORMAT, "version": VERSION, "name": "t",
            "skills": [{ "name": "s", "files": files.iter().map(|(p, d)| serde_json::json!({"path": p, "data": b64.encode(d)})).collect::<Vec<_>>() }]
        })
        .to_string()
    }

    #[test]
    fn rejects_paths_that_escape_or_hide() {
        assert!(decode(&stack(&[("SKILL.md", "x")])).is_ok());
        for bad in [
            "../x",
            "/etc/x",
            "a/../../x",
            ".git/config",
            "a//b",
            "a\\b",
            "a\nb",
            "",
        ] {
            assert!(
                decode(&stack(&[("SKILL.md", "x"), (bad, "y")])).is_err(),
                "{bad:?}"
            );
        }
        assert!(
            decode(&stack(&[("notes.md", "x")])).is_err(),
            "SKILL.md is required"
        );
        assert!(
            decode(&stack(&[("SKILL.md", "x"), ("a", "1"), ("a/b", "2")])).is_err(),
            "file and folder"
        );
        assert!(
            decode(&stack(&[("SKILL.md", "x"), ("SKILL.md", "y")])).is_err(),
            "duplicate"
        );
        assert!(decode(r#"{"format":"other","version":1,"name":"t","skills":[]}"#).is_err());
    }

    #[test]
    fn file_stems_are_safe() {
        assert_eq!(file_stem("My stack!"), "My-stack");
        assert_eq!(file_stem("../.."), "skills");
    }
}
