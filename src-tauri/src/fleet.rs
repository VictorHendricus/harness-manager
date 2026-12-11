//! Fleet repository: a git checkout whose skills folder is the desired state.
//!
//! The repo's skills folder is scanned like any other location (id [`FLEET`]) on the
//! fleet machine. A skill's frontmatter may restrict it to some machines
//! (`metadata.machines`); otherwise it belongs on every machine.
//!
//! Deploying makes every machine match: targeted machines get the repo version in a
//! skills folder each installed harness reads, untargeted machines lose their copies.
//! Each deployed copy records the version it got (a stamp, see [`ops::STAMP`]), so a
//! copy edited on its machine afterwards is told apart from one the repo moved past,
//! and is never overwritten unless the user says so.

use crate::config::{Config, FleetInfo};
use crate::harness::{self, FLEET, LocationKind};
use crate::host::{Host, PRELUDE, sq};
use crate::ops::{self, WriteOutcome};
use crate::scan::{Inventory, SkillCopy};
use crate::skill;
use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::time::Duration;

fn info(cfg: &Config) -> Result<FleetInfo> {
    cfg.fleet_info().context("no [fleet] repository configured")
}

fn host(cfg: &Config, f: &FleetInfo) -> Result<Host> {
    Ok(Host::for_machine(cfg.machine(&f.machine)?))
}

const GIT_ENV: &str = r#"
export GIT_TERMINAL_PROMPT=0 LC_ALL=C
cd "$H"/"$REPO" 2>/dev/null || { printf 'ERR\tRepository folder not found\n'; exit 0; }
git rev-parse --git-dir >/dev/null 2>&1 || { printf 'ERR\tNot a git repository\n'; exit 0; }
# One line from git's error output: hints and the `To <url>` line dropped, and the
# common "someone else pushed first" rejection explained.
gerr() {
  case "$1" in
    *'[rejected]'*'(fetch first)'*|*'[rejected]'*'(non-fast-forward)'*)
      printf 'the remote has commits this repo does not. Pull, then push again.' ;;
    *'CONFLICT'*)
      printf 'local commits conflict with the remote ones. Nothing was changed; merge them in a terminal.' ;;
    *) printf '%s' "$1" | sed '/^hint:/d; /^To /d' | tr '\n' ' ' ;;
  esac
}
"#;

#[derive(Debug, Serialize, Default)]
pub struct Change {
    /// Two-letter `git status --porcelain` code.
    pub code: String,
    pub path: String,
}

#[derive(Debug, Serialize, Default)]
pub struct FleetStatus {
    pub machine: String,
    pub path: String,
    pub skills_path: String,
    pub branch: String,
    pub head: String,
    pub head_subject: String,
    pub upstream: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    /// Uncommitted changes inside the skills folder.
    pub changes: Vec<Change>,
    /// Uncommitted changes elsewhere in the repo (not committed by this app).
    pub other_changes: u32,
    pub fetch_error: Option<String>,
    pub error: Option<String>,
}

pub async fn status(cfg: &Config, fetch: bool) -> Result<FleetStatus> {
    let f = info(cfg)?;
    let script = format!(
        r#"{PRELUDE}
REPO={repo}
{GIT_ENV}
if [ {fetch} = 1 ]; then
  if command -v timeout >/dev/null 2>&1; then e=$(timeout 20 git fetch -q 2>&1) || printf 'FETCHERR\t%s\n' "$(printf '%s' "$e" | tr '\n\t' '  ')"
  else e=$(git fetch -q 2>&1) || printf 'FETCHERR\t%s\n' "$(printf '%s' "$e" | tr '\n\t' '  ')"; fi
fi
printf 'BRANCH\t%s\n' "$(git symbolic-ref --short -q HEAD || echo '(detached)')"
printf 'HEAD\t%s\t%s\n' "$(git rev-parse --short HEAD 2>/dev/null)" "$(git log -1 --format=%s 2>/dev/null | tr '\t' ' ')"
if up=$(git rev-parse --abbrev-ref --symbolic-full-name '@{{u}}' 2>/dev/null); then
  printf 'UP\t%s\t%s\n' "$up" "$(git rev-list --left-right --count "$up"...HEAD | tr '\t' ' ')"
fi
git status --porcelain=v1 -uall | while IFS= read -r l; do printf 'C\t%s\t%s\n' "$(printf '%s' "$l" | cut -c1-2)" "$(printf '%s' "$l" | cut -c4-)"; done
"#,
        repo = sq(&f.repo_rel),
        fetch = if fetch { 1 } else { 0 },
    );
    let out = host(cfg, &f)?.run(&script, Duration::from_secs(40)).await?;
    let mut st = FleetStatus {
        machine: f.machine.clone(),
        path: format!("~/{}", f.repo_rel),
        skills_path: format!("~/{}", f.skills_rel),
        ..Default::default()
    };
    let prefix = format!("{}/", f.skills_sub);
    for line in String::from_utf8_lossy(&out).lines() {
        let p: Vec<&str> = line.splitn(3, '\t').collect();
        match p.as_slice() {
            ["ERR", e] => st.error = Some(e.to_string()),
            ["FETCHERR", e] => st.fetch_error = Some(e.trim().to_string()),
            ["BRANCH", b] => st.branch = b.to_string(),
            ["HEAD", h, s] => {
                st.head = h.to_string();
                st.head_subject = s.to_string();
            }
            ["UP", u, counts] => {
                st.upstream = Some(u.to_string());
                let mut it = counts.split(' ').filter_map(|x| x.parse().ok());
                st.behind = it.next().unwrap_or(0);
                st.ahead = it.next().unwrap_or(0);
            }
            ["C", code, path] => {
                let path = path.trim_matches('"');
                // Renames show as `old -> new`; judge by the new path.
                let target = path.rsplit(" -> ").next().unwrap_or(path);
                if target.starts_with(&prefix) {
                    st.changes.push(Change { code: code.to_string(), path: path.to_string() });
                } else {
                    st.other_changes += 1;
                }
            }
            _ => {}
        }
    }
    Ok(st)
}

#[derive(Debug, Serialize)]
pub struct GitResult {
    pub ok: bool,
    pub message: String,
}

async fn git(cfg: &Config, body: &str) -> Result<GitResult> {
    let f = info(cfg)?;
    let script = format!(
        "{PRELUDE}\nREPO={repo}\nSKILLS={skills}\n{GIT_ENV}\n{body}\n",
        repo = sq(&f.repo_rel),
        skills = sq(&f.skills_sub),
    );
    match host(cfg, &f)?.run(&script, Duration::from_secs(60)).await {
        Ok(out) => {
            let text = String::from_utf8_lossy(&out).trim().to_string();
            if let Some(e) = text.strip_prefix("ERR\t") {
                return Ok(GitResult { ok: false, message: e.to_string() });
            }
            Ok(GitResult { ok: true, message: text })
        }
        Err(e) => Ok(GitResult { ok: false, message: format!("{e:#}") }),
    }
}

/// Commit everything under the skills folder, optionally pushing.
pub async fn commit(cfg: &Config, message: &str, push: bool) -> Result<GitResult> {
    if message.trim().is_empty() {
        bail!("commit message is empty");
    }
    let body = format!(
        r#"set -e
git add -A -- "$SKILLS"
if git diff --cached --quiet -- "$SKILLS"; then printf 'ERR\tNothing to commit'; exit 0; fi
git commit -q -m {msg} -- "$SKILLS"
c=$(git rev-parse --short HEAD)
if [ {push} = 0 ]; then printf 'Committed %s' "$c"
elif e=$(git push -q 2>&1); then printf 'Committed %s and pushed' "$c"
else printf 'ERR\tCommitted %s, but push failed: %s' "$c" "$(gerr "$e")"; fi
"#,
        msg = sq(message.trim()),
        push = if push { 1 } else { 0 },
    );
    git(cfg, &body).await
}

/// Diff of uncommitted changes under the skills folder (untracked files included),
/// computed against a throwaway index so the real index is untouched.
pub async fn diff(cfg: &Config) -> Result<GitResult> {
    git(
        cfg,
        r#"set -e
tmp=$(mktemp); trap 'rm -f "$tmp"' EXIT
cp "$(git rev-parse --git-path index)" "$tmp" 2>/dev/null || :
GIT_INDEX_FILE=$tmp git add -A -- "$SKILLS"
GIT_INDEX_FILE=$tmp git diff --cached --no-color --no-ext-diff -- "$SKILLS" | head -c 600000"#,
    )
    .await
}

// Failures print `ERR\t…` and exit 0: a non-zero exit would drop stdout, where git's
// message is, and leave only an empty "script failed".
pub async fn push(cfg: &Config) -> Result<GitResult> {
    git(cfg, r#"if e=$(git push -q 2>&1); then printf 'Pushed'; else printf 'ERR\tPush failed: %s' "$(gerr "$e")"; fi"#).await
}

/// Pull, replaying local commits on top of the remote ones, so a commit made here
/// while another machine pushed can still go out. A conflict leaves the repo as it was.
pub async fn pull(cfg: &Config) -> Result<GitResult> {
    git(
        cfg,
        r#"if e=$(git pull -q --rebase --autostash 2>&1); then printf 'Up to date at %s' "$(git rev-parse --short HEAD)"
else git rebase --abort >/dev/null 2>&1; printf 'ERR\tPull failed: %s' "$(gerr "$e")"; fi"#,
    )
    .await
}

/// Copy a skill from a machine into the repo, optionally rewriting its targets
/// (`Some(empty)` = every machine). Does not commit.
pub async fn add(
    cfg: &Config,
    src_machine: &str,
    src_location: &str,
    skill: &str,
    targets: Option<&[String]>,
    expected_tree: Option<&str>,
) -> Result<WriteOutcome> {
    let f = info(cfg)?;
    let out = ops::sync_skill(cfg, src_machine, src_location, skill, &f.machine, FLEET, expected_tree).await?;
    if let (WriteOutcome::Ok { .. }, Some(t)) = (&out, targets) {
        set_targets(cfg, skill, t).await?;
    }
    Ok(out)
}

/// Rewrite a repo skill's target machines (empty = every machine).
pub async fn set_targets(cfg: &Config, skill: &str, targets: &[String]) -> Result<WriteOutcome> {
    let f = info(cfg)?;
    let (current, sha) = ops::read_skill_md(cfg, &f.machine, FLEET, skill).await?;
    let Some(next) = skill::with_targets(&current, targets) else {
        bail!("{skill}/SKILL.md has no frontmatter to record target machines in");
    };
    if next == current {
        return Ok(WriteOutcome::Ok { sha: String::new(), backup: None });
    }
    ops::write_skill_md(cfg, &f.machine, FLEET, skill, &next, Some(&sha)).await
}

// ---------------------------------------------------------------------------
// Deploy planning
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Action {
    /// Copy the repo version to `machine`/`location`. `expected` = current tree (None = new).
    Install {
        skill: String,
        machine: String,
        location: String,
        expected: Option<String>,
        #[serde(default)]
        reason: Reason,
    },
    /// Delete the copy at `machine`/`location` (the skill is not meant for that machine).
    Remove { skill: String, machine: String, location: String, expected: String },
}

/// Why an existing copy is replaced.
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum Reason {
    /// New copy, or the repo changed since this copy was deployed.
    #[default]
    Repo,
    /// The copy was edited on the machine and the user chose to replace it.
    Overwrite,
}

/// A copy edited on its machine since it was deployed. Deploying leaves it alone unless
/// the user overwrites it or adopts it as the new repo version.
#[derive(Debug, Clone, Serialize)]
pub struct Edited {
    pub skill: String,
    pub machine: String,
    pub location: String,
    pub tree: String,
    /// Repo version last deployed here (None: deployed before stamps existed, or copied
    /// by hand, so it is unknown whether it was edited or is just old).
    pub deployed: Option<String>,
    pub repo_tree: String,
    /// The repo also changed since this copy was deployed: either choice drops edits.
    pub repo_changed: bool,
    /// The repo skill's target machines, to keep when this copy becomes the repo version.
    pub targets: Option<Vec<String>>,
    /// What deploying would do for this skill if this copy were the repo version.
    pub adopt: Vec<Action>,
}

/// A copy that matches the repo but does not record it yet.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Stamp {
    pub skill: String,
    pub machine: String,
    pub location: String,
    pub tree: String,
}

#[derive(Debug, Serialize)]
pub struct Plan {
    pub actions: Vec<Action>,
    pub edited: Vec<Edited>,
    pub stamps: Vec<Stamp>,
    pub warnings: Vec<String>,
}

pub fn targets_machine(targets: Option<&Vec<String>>, machine: &str, label: &str) -> bool {
    match targets {
        None => true,
        Some(t) => t.iter().any(|x| x.eq_ignore_ascii_case(machine) || x.eq_ignore_ascii_case(label)),
    }
}

/// Harnesses installed on a machine (binary or app bundle found).
fn installed_harnesses<'a>(inv: &Inventory, infos: &'a [harness::HarnessInfo]) -> Vec<&'a harness::HarnessInfo> {
    infos.iter().filter(|h| crate::scan::installed(inv, h)).collect()
}

/// Work out what deploying would change. `only` limits the plan to one skill.
pub fn plan(cfg: &Config, invs: &[Inventory], only: Option<&str>) -> Result<Plan> {
    let mut p = plan_with(cfg, invs, only, None)?;
    for e in &mut p.edited {
        e.adopt = plan_with(cfg, invs, Some(&e.skill), Some(&e.tree))?.actions;
    }
    Ok(p)
}

/// [`plan`] without the adopt previews. `repo_tree` stands in for the repo version's
/// tree (with `only`), to preview making another copy the repo version.
fn plan_with(cfg: &Config, invs: &[Inventory], only: Option<&str>, repo_tree: Option<&str>) -> Result<Plan> {
    let f = info(cfg)?;
    let mut warnings = Vec::new();
    let Some(fleet_inv) = invs.iter().find(|i| i.machine == f.machine) else {
        bail!("fleet machine {} was not scanned", f.machine);
    };
    let repo_dir = format!("{}/{}", fleet_inv.home, f.skills_rel);
    let repo: Vec<&SkillCopy> = fleet_inv
        .skills
        .iter()
        .filter(|s| s.location == FLEET && only.is_none_or(|o| o == s.name))
        .collect();
    if let Some(o) = only
        && repo.is_empty()
    {
        bail!("{o} is not in the fleet repository");
    }
    let locs = harness::locations();
    let infos = harness::harness_infos();
    let mut actions = Vec::new();
    let mut edited = Vec::new();
    let mut stamps = Vec::new();

    for m in &cfg.machines {
        let Some(inv) = invs.iter().find(|i| i.machine == m.id) else {
            warnings.push(format!("{} was not scanned; skipped", m.display()));
            continue;
        };
        let harnesses = installed_harnesses(inv, &infos);
        for r in &repo {
            let targets = r.frontmatter.as_ref().and_then(|fm| fm.machines.as_ref());
            let targeted = targets_machine(targets, &m.id, m.display());
            let want = repo_tree.unwrap_or(&r.tree_sha);
            // Copies harnesses can see, deduplicated by resolved folder; links into the
            // repo itself are already in sync.
            let mut seen = HashSet::new();
            let copies: Vec<&SkillCopy> = inv
                .skills
                .iter()
                .filter(|s| s.name == r.name && s.location != FLEET)
                .filter(|s| {
                    let real = s.real_dir.as_deref().unwrap_or(&s.dir);
                    !(m.id == f.machine && real.starts_with(&repo_dir)) && seen.insert(real.to_string())
                })
                .collect();
            if !targeted {
                for c in copies {
                    actions.push(Action::Remove {
                        skill: r.name.clone(),
                        machine: m.id.clone(),
                        location: c.location.clone(),
                        expected: c.tree_sha.clone(),
                    });
                }
                continue;
            }
            let mut covered: HashSet<String> = inv
                .skills
                .iter()
                .filter(|s| s.name == r.name && s.location != FLEET)
                .map(|s| s.location.clone())
                .collect();
            for c in &copies {
                if c.tree_sha == want {
                    if c.deployed.as_deref() != Some(want) {
                        stamps.push(Stamp {
                            skill: r.name.clone(),
                            machine: m.id.clone(),
                            location: c.location.clone(),
                            tree: c.tree_sha.clone(),
                        });
                    }
                } else if c.deployed.as_deref() == Some(c.tree_sha.as_str()) {
                    // Still the version deployed here: the repo moved on.
                    actions.push(Action::Install {
                        skill: r.name.clone(),
                        machine: m.id.clone(),
                        location: c.location.clone(),
                        expected: Some(c.tree_sha.clone()),
                        reason: Reason::Repo,
                    });
                } else {
                    edited.push(Edited {
                        skill: r.name.clone(),
                        machine: m.id.clone(),
                        location: c.location.clone(),
                        tree: c.tree_sha.clone(),
                        deployed: c.deployed.clone(),
                        repo_tree: want.to_string(),
                        repo_changed: c.deployed.as_deref().is_some_and(|d| d != want),
                        targets: targets.cloned(),
                        adopt: Vec::new(),
                    });
                }
            }
            for h in &harnesses {
                let reads: Vec<&str> = locs
                    .iter()
                    .filter(|l| l.kind == LocationKind::SkillsDir && l.consumers.iter().any(|c| c.harness == h.id))
                    .map(|l| l.id.as_str())
                    .collect();
                if reads.iter().any(|l| covered.contains(*l)) {
                    continue;
                }
                let Some(target) = h.skills_install else { continue };
                covered.insert(target.to_string());
                actions.push(Action::Install {
                    skill: r.name.clone(),
                    machine: m.id.clone(),
                    location: target.to_string(),
                    expected: None,
                    reason: Reason::Repo,
                });
            }
        }
    }
    Ok(Plan { actions, edited, stamps, warnings })
}

#[derive(Debug, Serialize)]
pub struct ActionResult {
    pub action: Action,
    pub ok: bool,
    pub message: String,
}

/// Run planned actions, then record `stamps`. Each action re-checks the target's hash,
/// so a stale plan fails per action instead of overwriting newer work.
pub async fn apply(cfg: &Config, actions: Vec<Action>, stamps: &[Stamp]) -> Result<Vec<ActionResult>> {
    let f = info(cfg)?;
    let mut results = Vec::new();
    for a in actions {
        let r = match &a {
            Action::Install { skill, machine, location, expected, .. } => {
                ops::sync_skill(cfg, &f.machine, FLEET, skill, machine, location, expected.as_deref()).await
            }
            Action::Remove { skill, machine, location, expected } => {
                ops::remove_skill(cfg, machine, location, skill, expected).await
            }
        };
        let (ok, message) = match r {
            Ok(WriteOutcome::Ok { backup, .. }) => {
                (true, backup.map(|b| format!("backup: {b}")).unwrap_or_default())
            }
            Ok(WriteOutcome::Conflict { .. }) => (false, "changed since the plan was made; rescan".into()),
            Err(e) => (false, format!("{e:#}")),
        };
        results.push(ActionResult { action: a, ok, message });
    }
    write_stamps(cfg, stamps).await;
    Ok(results)
}

/// Record copies that already match the repo as deployed. Bookkeeping only: a machine
/// that cannot be reached just keeps showing its copies as unrecorded.
pub async fn write_stamps(cfg: &Config, stamps: &[Stamp]) {
    let mut by_machine: std::collections::BTreeMap<&str, Vec<_>> = Default::default();
    for s in stamps {
        by_machine.entry(&s.machine).or_default().push((s.location.clone(), s.skill.clone(), s.tree.clone()));
    }
    futures::future::join_all(by_machine.iter().map(|(m, items)| ops::stamp_skills(cfg, m, items))).await;
}
