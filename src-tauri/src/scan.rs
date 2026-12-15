//! Inventory scan: one shell script per machine, one round trip.
//!
//! The script prints tab-separated records; file contents are base64 so they
//! survive the line protocol. Records:
//!
//! - `P host home`                         machine identity
//! - `B binary path`                       detected executable (empty path = not found)
//! - `L loc exists`                        location existence (0/1)
//! - `I loc path sha mtime size deployed b64`  instructions file
//!   (`deployed`: the repo sha recorded when the fleet last wrote it, empty when none)
//! - `S loc dir real md_sha tree_sha mtime nfiles deployed b64`  skill folder with its SKILL.md
//!   (`deployed`: the tree hash in its `.hm-deployed` stamp, empty when none)
//! - `X loc path b64`                      `*-managed-skills.json` manifest

use crate::config::{Config, MachineConfig};
use crate::harness::{self, Location, LocationKind};
use crate::host::{Host, PRELUDE, sq};
use crate::skill::{self, Frontmatter};
use anyhow::Result;
use base64::Engine;
use serde::Serialize;
use std::collections::HashMap;
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Serialize)]
pub struct Inventory {
    pub machine: String,
    pub hostname: String,
    pub home: String,
    pub scanned_ms: u64,
    pub binaries: HashMap<String, Option<String>>,
    /// Location id -> exists on this machine.
    pub locations: HashMap<String, bool>,
    pub instructions: Vec<InstructionFile>,
    pub skills: Vec<SkillCopy>,
}

#[derive(Debug, Clone, Serialize)]
pub struct InstructionFile {
    pub location: String,
    pub path: String,
    pub sha: String,
    pub mtime: i64,
    pub size: u64,
    /// Sha of the repo version last deployed here ([`crate::ops::instructions_stamp`]); a
    /// file whose sha differs from it was edited on the machine.
    pub deployed: Option<String>,
    pub content: String,
    pub lints: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SkillCopy {
    pub location: String,
    /// Skill folder name (the canonical skill id).
    pub name: String,
    pub dir: String,
    /// Resolved path when `dir` is a symlink.
    pub real_dir: Option<String>,
    pub md_sha: String,
    /// Hash over every non-hidden file in the folder.
    pub tree_sha: String,
    pub mtime: i64,
    pub file_count: u32,
    /// Tree hash recorded in the folder's deploy stamp ([`crate::ops::STAMP`]): the repo
    /// version last deployed here. A copy whose tree differs from it was edited on the machine.
    pub deployed: Option<String>,
    pub content: String,
    pub frontmatter: Option<Frontmatter>,
    pub managed_by: Option<String>,
    pub lints: Vec<String>,
}

/// Identity and harness-binary detection: the part of a scan that needs no file contents.
fn detect_script() -> String {
    let mut s = String::from(PRELUDE);
    s.push_str(
        r#"
export PATH="$PATH:$H/.local/bin:$H/.claude/local:$H/.volta/bin:$H/.bun/bin:$H/.opencode/bin:$H/.npm-global/bin:$H/.local/share/mise/shims:/usr/local/bin:/opt/homebrew/bin"
printf 'P\t%s\t%s\n' "$(hostname 2>/dev/null || uname -n)" "$H"
"#,
    );
    for h in harness::all() {
        for b in h.binaries() {
            // Absolute or ~/ entries are app bundles (macOS) checked for existence.
            let probe = if let Some(rest) = b.strip_prefix("~/") {
                format!("p=\"$H\"/{}; [ -e \"$p\" ] && printf %s \"$p\"", sq(rest))
            } else if b.starts_with('/') {
                format!("[ -e {p} ] && printf %s {p}", p = sq(b))
            } else {
                format!("command -v {} 2>/dev/null", sq(b))
            };
            s.push_str(&format!("printf 'B\\t%s\\t%s\\n' {} \"$({probe} || true)\"\n", sq(b)));
        }
    }
    s
}

pub fn build_script(locations: &[Location]) -> String {
    let mut s = detect_script();
    for loc in locations {
        let id = sq(&loc.id);
        let path = format!("\"$H\"/{}", sq(&loc.home_rel));
        let stamp = format!("\"$H\"/{}/{}", crate::ops::INSTRUCTIONS_STAMPS, id);
        match loc.kind {
            LocationKind::Instructions => s.push_str(&format!(
                r#"f={path}
if [ -f "$f" ]; then
    printf 'L\t%s\t1\n' {id}
    printf 'I\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' {id} "$f" "$(sha < "$f")" "$(mt "$f")" "$(sz "$f")" "$(head -n1 {stamp} 2>/dev/null | tr -dc '0-9a-f')" "$(b64 < "$f")"
elif [ -e "$f" ] || [ -L "$f" ]; then
    printf 'L\t%s\t1\n' {id}
else
    printf 'L\t%s\t0\n' {id}
fi
"#
            )),
            LocationKind::SkillsDir => s.push_str(&format!(
                r#"d={path}
if [ -d "$d" ]; then
  printf 'L\t%s\t1\n' {id}
  for s in "$d"/*/; do
    s=${{s%/}}; [ -f "$s/SKILL.md" ] || continue
    r=""; [ -L "$s" ] && r=$(readlink -f "$s" 2>/dev/null || readlink "$s")
    printf 'S\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' {id} "$s" "$r" "$(sha < "$s/SKILL.md")" "$(tree "$s")" "$(mt "$s/SKILL.md")" "$(cd "$s" && find . -type f ! -path '*/.*' | wc -l | tr -d ' ')" "$(head -n1 "$s/.hm-deployed" 2>/dev/null | tr -dc '0-9a-f')" "$(b64 < "$s/SKILL.md")"
  done
  for m in "$d"/.*-managed-skills.json; do [ -f "$m" ] && printf 'X\t%s\t%s\t%s\n' {id} "$m" "$(b64 < "$m")"; done
else printf 'L\t%s\t0\n' {id}; fi
"#
            )),
        }
    }
    s.push_str("exit 0\n");
    s
}

fn decode(b64: &str) -> String {
    let bytes = base64::engine::general_purpose::STANDARD.decode(b64.trim()).unwrap_or_default();
    String::from_utf8_lossy(&bytes).into_owned()
}

pub fn parse(machine: &str, out: &str, elapsed: Duration) -> Inventory {
    let mut inv = Inventory {
        machine: machine.to_string(),
        hostname: String::new(),
        home: String::new(),
        scanned_ms: elapsed.as_millis() as u64,
        binaries: HashMap::new(),
        locations: HashMap::new(),
        instructions: Vec::new(),
        skills: Vec::new(),
    };
    // location id -> (owner, skill names)
    let mut managed: Vec<(String, String, Vec<String>)> = Vec::new();

    for line in out.lines() {
        let f: Vec<&str> = line.split('\t').collect();
        match f.as_slice() {
            ["P", host, home] => {
                inv.hostname = host.to_string();
                inv.home = home.to_string();
            }
            ["B", bin, path] => {
                inv.binaries.insert(bin.to_string(), Some(path.to_string()).filter(|p| !p.is_empty()));
            }
            ["L", loc, exists] => {
                inv.locations.insert(loc.to_string(), *exists == "1");
            }
            ["I", loc, path, sha, mtime, size, deployed, b64] => {
                let content = decode(b64);
                let lints = skill::lint_instructions(&content);
                inv.instructions.push(InstructionFile {
                    location: loc.to_string(),
                    path: path.to_string(),
                    sha: sha.to_string(),
                    mtime: mtime.parse().unwrap_or(0),
                    size: size.parse().unwrap_or(0),
                    deployed: Some(deployed.to_string()).filter(|d| !d.is_empty()),
                    content,
                    lints,
                });
            }
            ["S", loc, dir, real, md_sha, tree_sha, mtime, nfiles, deployed, b64] => {
                let content = decode(b64);
                let name = dir.rsplit('/').next().unwrap_or(dir).to_string();
                let frontmatter = skill::parse_frontmatter(&content);
                let lints = skill::lint_skill(&name, &content, frontmatter.as_ref());
                inv.skills.push(SkillCopy {
                    location: loc.to_string(),
                    name,
                    dir: dir.to_string(),
                    real_dir: Some(real.to_string()).filter(|r| !r.is_empty()),
                    md_sha: md_sha.to_string(),
                    tree_sha: tree_sha.to_string(),
                    mtime: mtime.parse().unwrap_or(0),
                    file_count: nfiles.parse().unwrap_or(0),
                    deployed: Some(deployed.to_string()).filter(|d| !d.is_empty()),
                    content,
                    frontmatter,
                    managed_by: None,
                    lints,
                });
            }
            ["X", loc, _path, b64] => {
                if let Ok(v) = serde_json::from_str::<serde_json::Value>(&decode(b64)) {
                    let owner = v["owner"].as_str().unwrap_or("external tool").to_string();
                    let names = v["skills"]
                        .as_object()
                        .map(|o| o.keys().cloned().collect())
                        .unwrap_or_default();
                    managed.push((loc.to_string(), owner, names));
                }
            }
            _ => {}
        }
    }
    for (loc, owner, names) in managed {
        for s in inv.skills.iter_mut().filter(|s| s.location == loc && names.contains(&s.name)) {
            s.managed_by = Some(owner.clone());
        }
    }
    inv
}

/// Which harnesses a host has, without reading any of its files. Used to preview a
/// machine before it is added.
#[derive(Debug, Clone, Serialize)]
pub struct Probe {
    pub hostname: String,
    /// Ids of the harnesses found.
    pub harnesses: Vec<String>,
}

pub async fn probe(machine: &MachineConfig) -> Result<Probe> {
    let host = Host::for_machine(machine);
    let mut script = detect_script();
    script.push_str("exit 0\n");
    let out = host.run(&script, Duration::from_secs(25)).await?;
    let inv = parse(&machine.id, &String::from_utf8_lossy(&out), Duration::ZERO);
    let harnesses = harness::harness_infos()
        .iter()
        .filter(|h| installed(&inv, h))
        .map(|h| h.id.to_string())
        .collect();
    Ok(Probe { hostname: inv.hostname, harnesses })
}

pub async fn scan(cfg: &Config, machine: &MachineConfig) -> Result<Inventory> {
    let host = Host::for_machine(machine);
    let start = Instant::now();
    let locs = harness::locations_for(cfg, &machine.id);
    let script = build_script(&locs);
    let out = host.run(&script, Duration::from_secs(60)).await?;
    let mut inv = parse(&machine.id, &String::from_utf8_lossy(&out), start.elapsed());
    hide_uninstalled(&mut inv, &locs);
    Ok(inv)
}

/// A harness counts as installed when one of its binaries (or app bundles) is found.
pub fn installed(inv: &Inventory, h: &harness::HarnessInfo) -> bool {
    h.binaries.iter().any(|b| inv.binaries.get(*b).is_some_and(|p| p.is_some()))
}

/// Drop files in locations that no installed harness reads (leftovers from an
/// uninstalled tool), so they neither show up nor get touched by deploys.
fn hide_uninstalled(inv: &mut Inventory, locs: &[harness::Location]) {
    let infos = harness::harness_infos();
    let read: std::collections::HashSet<&str> = locs
        .iter()
        .filter(|l| {
            harness::is_fleet(&l.id)
                || l.consumers.iter().any(|c| infos.iter().any(|h| h.id == c.harness && installed(inv, h)))
        })
        .map(|l| l.id.as_str())
        .collect();
    inv.skills.retain(|s| read.contains(s.location.as_str()));
    inv.instructions.retain(|f| read.contains(f.location.as_str()));
    for (id, exists) in inv.locations.iter_mut() {
        if !read.contains(id.as_str()) {
            *exists = false;
        }
    }
}
