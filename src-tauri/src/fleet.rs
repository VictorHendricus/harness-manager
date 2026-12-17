//! Fleet repository: a git checkout whose skills folder and global instructions file
//! (`agents/AGENTS.md`) are the desired state.
//!
//! The repo's skills folder is scanned like any other location (id [`FLEET`]) on the
//! fleet machine, and its instructions file likewise (id [`FLEET_AGENTS`]). Deploying
//! writes the instructions file to the instructions file of every installed harness,
//! treating it like one more skill named [`INSTRUCTIONS`]: it is never removed, and has
//! no per-machine targets. A skill's frontmatter may restrict it to some machines
//! (`metadata.machines`); otherwise it belongs on every machine.
//!
//! Deploying makes every machine match: targeted machines get the repo version in a
//! skills folder each installed harness reads, untargeted machines lose their copies.
//! Each deployed copy records the version it got (a stamp, see [`ops::STAMP`]), so a
//! copy edited on its machine afterwards is told apart from one the repo moved past,
//! and is never overwritten unless the user says so.

use crate::config::{Config, FleetInfo};
use crate::harness::{self, FLEET, FLEET_AGENTS, LocationKind};
use crate::host::{Host, PRELUDE, sq};
use crate::ops::{self, WriteOutcome};
use crate::scan::{Inventory, SkillCopy};
use crate::skill;
use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::time::Duration;

/// Name under which the global instructions file is planned and deployed, next to skills.
pub const INSTRUCTIONS: &str = crate::config::INSTRUCTIONS_FILE;

/// What a deploy item is: a skill folder, or the global instructions file.
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Item {
    #[default]
    Skill,
    Instructions,
}

fn info(cfg: &Config) -> Result<FleetInfo> {
    cfg.fleet_info().context("no [fleet] repository configured")
}

fn host(cfg: &Config, f: &FleetInfo) -> Result<Host> {
    Ok(Host::for_machine(cfg.machine(&f.machine)?))
}

/// Leaves the repo paths this app manages (skills and agents folders that hold files git
/// knows or could add) in `$@`, so a pathspec for a missing or empty folder never fails.
const PATHS: &str = r#"
set --
for p in "$SKILLS" "$AGENTS"; do
  if [ -n "$(git ls-files -co --exclude-standard -- "$p" | head -n1)" ]; then set -- "$@" "$p"; fi
done
"#;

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
    pub agents_path: String,
    pub branch: String,
    pub head: String,
    pub head_subject: String,
    pub upstream: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    /// Uncommitted changes inside the skills folder or the agents folder.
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
        agents_path: format!("~/{}/{}", f.repo_rel, f.agents_sub),
        ..Default::default()
    };
    let prefixes = [format!("{}/", f.skills_sub), format!("{}/", f.agents_sub)];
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
                if prefixes.iter().any(|p| target.starts_with(p.as_str())) {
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
        "{PRELUDE}\nREPO={repo}\nSKILLS={skills}\nAGENTS={agents}\n{GIT_ENV}\n{body}\n",
        repo = sq(&f.repo_rel),
        skills = sq(&f.skills_sub),
        agents = sq(&f.agents_sub),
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

/// Commit everything under the skills and agents folders, optionally pushing.
pub async fn commit(cfg: &Config, message: &str, push: bool) -> Result<GitResult> {
    if message.trim().is_empty() {
        bail!("commit message is empty");
    }
    let body = format!(
        r#"set -e
{PATHS}
[ $# -gt 0 ] || {{ printf 'ERR\tNothing to commit'; exit 0; }}
git add -A -- "$@"
if git diff --cached --quiet -- "$@"; then printf 'ERR\tNothing to commit'; exit 0; fi
git commit -q -m {msg} -- "$@"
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

/// Diff of uncommitted changes under the skills and agents folders (untracked files included),
/// computed against a throwaway index so the real index is untouched.
pub async fn diff(cfg: &Config) -> Result<GitResult> {
    git(
        cfg,
        &format!(
            r#"set -e
{PATHS}
[ $# -gt 0 ] || exit 0
tmp=$(mktemp); trap 'rm -f "$tmp"' EXIT
cp "$(git rev-parse --git-path index)" "$tmp" 2>/dev/null || :
GIT_INDEX_FILE=$tmp git add -A -- "$@"
GIT_INDEX_FILE=$tmp git diff --cached --no-color --no-ext-diff -- "$@" | head -c 600000"#
        ),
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

/// Pull, and when a local commit and an incoming one change the same lines, keep
/// `prefer`'s side instead of stopping (`None`: stop and leave the repo as it was).
pub async fn pull_with(cfg: &Config, prefer: Option<Prefer>) -> Result<GitResult> {
    // During a rebase "ours" is the upstream and "theirs" the local commit being replayed.
    let x = match prefer {
        None => "",
        Some(Prefer::Mine) => "-X theirs",
        Some(Prefer::Remote) => "-X ours",
    };
    git(
        cfg,
        &format!(
            r#"if e=$(git pull -q --rebase --autostash {x} 2>&1); then
  # Restoring uncommitted changes can clash with what came in; git then leaves markers.
  u=$(git diff --name-only --diff-filter=U | tr '\n' ' ')
  if [ -n "$u" ]; then printf 'ERR\tPulled, but uncommitted changes clash with it in: %s. Fix the conflict markers in the repo.' "$u"
  else printf 'Up to date at %s' "$(git rev-parse --short HEAD)"; fi
else git rebase --abort >/dev/null 2>&1; printf 'ERR\tPull failed: %s' "$(gerr "$e")"; fi"#
        ),
    )
    .await
}

/// Which side wins where a local commit and an incoming one changed the same lines.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Prefer {
    Mine,
    Remote,
}

/// Path of a skill folder inside the repo.
pub fn skill_path(f: &FleetInfo, skill: &str) -> String {
    format!("{}/{}", f.skills_sub, skill)
}

/// Path of a skill's SKILL.md inside the repo, for writes that touch only that file.
pub fn skill_md_path(f: &FleetInfo, skill: &str) -> String {
    format!("{}/SKILL.md", skill_path(f, skill))
}

/// Path of the global instructions file inside the repo.
pub fn agents_path(f: &FleetInfo) -> String {
    format!("{}/{}", f.agents_sub, INSTRUCTIONS)
}

/// Commit `paths` (relative to the repo) if they changed, and nothing else: changes made
/// to other files outside this app stay uncommitted. Local only, never pushes.
pub async fn autocommit(cfg: &Config, message: &str, paths: &[String]) -> Result<GitResult> {
    if message.trim().is_empty() || paths.is_empty() {
        bail!("nothing to commit");
    }
    let list: Vec<String> = paths.iter().map(|p| sq(p)).collect();
    let body = format!(
        r#"set --
for p in {list}; do
  if [ -n "$(git ls-files -co --exclude-standard -- "$p" | head -n1)" ]; then set -- "$@" "$p"; fi
done
[ $# -gt 0 ] || {{ printf 'Nothing to commit'; exit 0; }}
git add -A -- "$@" || {{ printf 'ERR\tgit add failed'; exit 0; }}
if git diff --cached --quiet -- "$@"; then printf 'Nothing to commit'; exit 0; fi
if e=$(git commit -q -m {msg} -- "$@" 2>&1); then printf 'Committed %s' "$(git rev-parse --short HEAD)"
else printf 'ERR\tCommit failed: %s' "$(gerr "$e")"; fi
"#,
        list = list.join(" "),
        msg = sq(message.trim()),
    );
    git(cfg, &body).await
}

/// One commit in the repo's history.
#[derive(Debug, Serialize, Clone, Default)]
pub struct LogEntry {
    pub id: String,
    pub short: String,
    pub time: i64,
    pub author: String,
    pub subject: String,
    /// On the upstream branch already (false when there is no upstream).
    pub pushed: bool,
    pub files: Vec<String>,
}

#[derive(Debug, Serialize, Default)]
pub struct History {
    pub commits: Vec<LogEntry>,
    /// Upstream branch name, e.g. `origin/main`.
    pub upstream: Option<String>,
    /// Full id of the upstream's head commit.
    pub upstream_head: Option<String>,
    /// Commit each machine was last fully deployed from, by machine id.
    pub machines: std::collections::BTreeMap<String, String>,
}

/// Where the commit each machine was last fully deployed from is kept, on the fleet machine.
const DEPLOYED_COMMITS: &str = ".local/state/harness-manager/deployed-commit";

fn parse_log(text: &str, out: &mut Vec<LogEntry>) {
    for line in text.lines() {
        let p: Vec<&str> = line.splitn(6, '\t').collect();
        match p.as_slice() {
            ["COMMIT", id, short, time, author, subject] => out.push(LogEntry {
                id: id.to_string(),
                short: short.to_string(),
                time: time.parse().unwrap_or(0),
                author: author.to_string(),
                subject: subject.to_string(),
                ..Default::default()
            }),
            [f] if !f.is_empty() => {
                if let Some(c) = out.last_mut() {
                    c.files.push(f.to_string());
                }
            }
            _ => {}
        }
    }
}

/// Split script output at the first line that is exactly `marker`.
fn split_at_line<'a>(text: &'a str, marker: &str) -> (&'a str, &'a str) {
    let mut at = 0;
    for line in text.split_inclusive('\n') {
        if line.trim_end_matches('\n') == marker {
            return (&text[..at], &text[at + line.len()..]);
        }
        at += line.len();
    }
    (text, "")
}

const LOG_FMT: &str = "COMMIT%x09%H%x09%h%x09%ct%x09%an%x09%s";

/// The newest `limit` commits, which of them are pushed, and where each machine is.
pub async fn log(cfg: &Config, limit: u32) -> Result<History> {
    let r = git(
        cfg,
        &format!(
            r#"git rev-parse -q --verify HEAD >/dev/null || exit 0
if up=$(git rev-parse --abbrev-ref --symbolic-full-name '@{{u}}' 2>/dev/null); then
  printf 'UP\t%s\t%s\n' "$up" "$(git rev-parse '@{{u}}')"
  git rev-list '@{{u}}..HEAD' | sed 's/^/LOCAL\t/'
fi
d="$H/{DEPLOYED_COMMITS}"
if [ -d "$d" ]; then for f in "$d"/*; do [ -f "$f" ] && printf 'AT\t%s\t%s\n' "${{f##*/}}" "$(head -n1 "$f")"; done; fi
echo LOG
git log -n {limit} --format='{LOG_FMT}' --name-only"#
        ),
    )
    .await?;
    if !r.ok {
        bail!("{}", r.message);
    }
    let mut h = History::default();
    let mut local = HashSet::new();
    let (head, body) = split_at_line(&r.message, "LOG");
    for line in head.lines() {
        let p: Vec<&str> = line.splitn(3, '\t').collect();
        match p.as_slice() {
            ["UP", up, id] => {
                h.upstream = Some(up.to_string());
                h.upstream_head = Some(id.to_string());
            }
            ["LOCAL", id] => {
                local.insert(id.to_string());
            }
            ["AT", m, id] => {
                h.machines.insert(m.to_string(), id.to_string());
            }
            _ => {}
        }
    }
    parse_log(body, &mut h.commits);
    for c in &mut h.commits {
        c.pushed = h.upstream.is_some() && !local.contains(&c.id);
    }
    Ok(h)
}

/// Remember that `machines` were deployed from the repo's current commit.
pub async fn record_deployed(cfg: &Config, machines: &[String]) -> Result<()> {
    if machines.is_empty() {
        return Ok(());
    }
    let list: Vec<String> = machines.iter().map(|m| sq(m)).collect();
    let paths = match cfg.fleet_info() {
        Some(f) => format!("{} {}", sq(&f.skills_sub), sq(&f.agents_sub)),
        None => return Ok(()),
    };
    let r = git(
        cfg,
        &format!(
            r#"c=$(git rev-parse HEAD) || exit 0
# Deploy copied the working tree: it equals HEAD only if nothing there is uncommitted.
[ -z "$(git status --porcelain -- {paths})" ] || exit 0
d="$H/{DEPLOYED_COMMITS}"; mkdir -p "$d"
for m in {list}; do printf '%s\n' "$c" > "$d/$m"; done"#,
            list = list.join(" "),
            paths = paths,
        ),
    )
    .await?;
    if !r.ok {
        bail!("{}", r.message);
    }
    Ok(())
}

/// One file's two versions, for the diff view. `None` = the file does not exist on that side.
#[derive(Debug, Serialize, Default)]
pub struct FileChange {
    pub path: String,
    pub before: Option<String>,
    pub after: Option<String>,
    /// Not text: no content is sent.
    pub binary: bool,
}

/// Files under the skills and agents folders changed between `from` and `to`
/// (revisions, evaluated in the repo), with both versions. Script fragment.
fn changes_script(from: &str, to: &str) -> String {
    format!(
        r#"git diff --name-only --no-renames {from} {to} -- "$SKILLS" "$AGENTS" | head -n 200 | while IFS= read -r p; do
  printf 'FILE\t%s\n' "$p"
  if git cat-file -e {from}:"$p" 2>/dev/null; then printf 'A\t%s\n' "$(git show {from}:"$p" | head -c 300000 | b64)"; fi
  if git cat-file -e {to}:"$p" 2>/dev/null; then printf 'B\t%s\n' "$(git show {to}:"$p" | head -c 300000 | b64)"; fi
done"#
    )
}

fn parse_changes(text: &str) -> Vec<FileChange> {
    use base64::Engine;
    let dec = |b: &str| -> (Option<String>, bool) {
        let bytes = base64::engine::general_purpose::STANDARD.decode(b.trim()).unwrap_or_default();
        if bytes.contains(&0) {
            return (None, true);
        }
        match String::from_utf8(bytes) {
            Ok(s) => (Some(s), false),
            Err(_) => (None, true),
        }
    };
    let mut out: Vec<FileChange> = Vec::new();
    for line in text.lines() {
        let Some((tag, rest)) = line.split_once('\t') else { continue };
        match tag {
            "FILE" => out.push(FileChange { path: rest.to_string(), ..Default::default() }),
            "A" | "B" => {
                let Some(f) = out.last_mut() else { continue };
                let (content, binary) = dec(rest);
                f.binary |= binary;
                let content = if f.binary { Some(String::new()) } else { content };
                if tag == "A" { f.before = content } else { f.after = content }
            }
            _ => {}
        }
    }
    out
}

/// What one commit changed under the skills and agents folders.
pub async fn show(cfg: &Config, id: &str) -> Result<Vec<FileChange>> {
    if !id.chars().all(|c| c.is_ascii_hexdigit()) || id.is_empty() {
        bail!("not a commit id: {id}");
    }
    let r = git(
        cfg,
        &format!(
            "ID={id}\nPARENT=$(git rev-parse -q --verify \"$ID^\" 2>/dev/null || git hash-object -t tree /dev/null)\n{}",
            changes_script("\"$PARENT\"", "\"$ID\"")
        ),
    )
    .await?;
    if !r.ok {
        bail!("{}", r.message);
    }
    Ok(parse_changes(&r.message))
}

/// What a Pull would bring in: the upstream commits this repo lacks, every file they
/// change (this repo's version and the upstream one), and the files local unpushed
/// commits changed too.
#[derive(Debug, Serialize, Default)]
pub struct Incoming {
    pub upstream: Option<String>,
    pub commits: Vec<LogEntry>,
    pub files: Vec<FileChange>,
    /// Paths changed both upstream and in local commits that are not pushed.
    pub conflicts: Vec<String>,
    /// Local commits not on the upstream yet.
    pub unpushed: u32,
}

pub async fn incoming(cfg: &Config) -> Result<Incoming> {
    let r = git(
        cfg,
        &format!(
            r#"up=$(git rev-parse --abbrev-ref --symbolic-full-name '@{{u}}' 2>/dev/null) || {{ printf 'NOUP\n'; exit 0; }}
printf 'UP\t%s\n' "$up"
printf 'UNPUSHED\t%s\n' "$(git rev-list --count '@{{u}}..HEAD')"
BASE=$(git merge-base HEAD '@{{u}}')
git diff --name-only "$BASE" HEAD -- "$SKILLS" "$AGENTS" | sed 's/^/MINE\t/'
git diff --name-only "$BASE" '@{{u}}' -- "$SKILLS" "$AGENTS" | sed 's/^/THEIRS\t/'
git log --format='{LOG_FMT}' --name-only 'HEAD..@{{u}}' | sed 's/^/L\t/'
echo CHANGES
{}"#,
            changes_script("HEAD", "'@{u}'")
        ),
    )
    .await?;
    if !r.ok {
        bail!("{}", r.message);
    }
    let mut inc = Incoming::default();
    let (head, body) = split_at_line(&r.message, "CHANGES");
    let (mut mine, mut theirs) = (HashSet::new(), Vec::new());
    let mut log_text = String::new();
    for line in head.lines() {
        let Some((tag, rest)) = line.split_once('\t') else { continue };
        match tag {
            "UP" => inc.upstream = Some(rest.to_string()),
            "UNPUSHED" => inc.unpushed = rest.parse().unwrap_or(0),
            "MINE" => {
                mine.insert(rest.to_string());
            }
            "THEIRS" => theirs.push(rest.to_string()),
            "L" => {
                log_text.push_str(rest);
                log_text.push('\n');
            }
            _ => {}
        }
    }
    parse_log(&log_text, &mut inc.commits);
    for c in &mut inc.commits {
        c.pushed = true;
    }
    inc.conflicts = theirs.into_iter().filter(|p| mine.contains(p)).collect();
    inc.files = parse_changes(body);
    Ok(inc)
}

/// Add a commit that undoes `id`. A revert that does not apply cleanly changes nothing.
pub async fn revert(cfg: &Config, id: &str) -> Result<GitResult> {
    if !id.chars().all(|c| c.is_ascii_hexdigit()) || id.is_empty() {
        bail!("not a commit id: {id}");
    }
    git(
        cfg,
        &format!(
            r#"if e=$(git revert --no-edit {id} 2>&1); then printf 'Committed %s' "$(git rev-parse --short HEAD)"
else git revert --abort >/dev/null 2>&1; printf 'ERR\tRevert failed: %s' "$(printf '%s' "$e" | sed '/^hint:/d' | tr '\n' ' ')"; fi"#
        ),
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

/// Copy a machine's instructions file into the repo's `agents/AGENTS.md` (created when
/// the repo has none). `expected` is the repo file's sha (`None` = it must not exist).
/// Does not commit.
pub async fn add_instructions(
    cfg: &Config,
    src_machine: &str,
    src_location: &str,
    expected: Option<&str>,
) -> Result<WriteOutcome> {
    let f = info(cfg)?;
    ops::sync_instructions(cfg, src_machine, src_location, &f.machine, FLEET_AGENTS, expected).await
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
        /// The skill's name, or [`INSTRUCTIONS`] for the instructions file.
        skill: String,
        machine: String,
        location: String,
        /// Tree of the current copy, or sha of the current instructions file.
        expected: Option<String>,
        #[serde(default)]
        reason: Reason,
        #[serde(default)]
        item: Item,
    },
    /// Delete the copy at `machine`/`location` (the skill is not meant for that machine).
    /// Instructions files are never removed.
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
    pub item: Item,
    /// The skill's name, or [`INSTRUCTIONS`].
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
    #[serde(default)]
    pub item: Item,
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
    /// Machines scanned for this plan; others are left out of it.
    pub scanned: Vec<String>,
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
    let only_instructions = only == Some(INSTRUCTIONS);
    let repo: Vec<&SkillCopy> = fleet_inv
        .skills
        .iter()
        .filter(|s| s.location == FLEET && !only_instructions && only.is_none_or(|o| o == s.name))
        .collect();
    let repo_instructions = fleet_inv
        .instructions
        .iter()
        .find(|i| i.location == FLEET_AGENTS)
        .filter(|_| only.is_none() || only_instructions);
    if let Some(o) = only
        && repo.is_empty()
        && repo_instructions.is_none()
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
                            item: Item::Skill,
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
                        item: Item::Skill,
                    });
                } else {
                    edited.push(Edited {
                        item: Item::Skill,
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
                    item: Item::Skill,
                });
            }
        }
        if let Some(r) = repo_instructions {
            let want = repo_tree.unwrap_or(&r.sha);
            let mut seen = HashSet::new();
            for h in &harnesses {
                let Some(target) = h.instructions_install else { continue };
                if !seen.insert(target) {
                    continue;
                }
                let at = |sha: Option<String>| Action::Install {
                    skill: INSTRUCTIONS.into(),
                    machine: m.id.clone(),
                    location: target.to_string(),
                    expected: sha,
                    reason: Reason::Repo,
                    item: Item::Instructions,
                };
                let Some(c) = inv.instructions.iter().find(|i| i.location == target) else {
                    actions.push(at(None));
                    continue;
                };
                if c.sha == want {
                    if c.deployed.as_deref() != Some(want) {
                        stamps.push(Stamp {
                            item: Item::Instructions,
                            skill: INSTRUCTIONS.into(),
                            machine: m.id.clone(),
                            location: c.location.clone(),
                            tree: c.sha.clone(),
                        });
                    }
                } else if c.deployed.as_deref() == Some(c.sha.as_str()) {
                    // Still the version deployed here: the repo moved on.
                    actions.push(at(Some(c.sha.clone())));
                } else {
                    edited.push(Edited {
                        item: Item::Instructions,
                        skill: INSTRUCTIONS.into(),
                        machine: m.id.clone(),
                        location: c.location.clone(),
                        tree: c.sha.clone(),
                        deployed: c.deployed.clone(),
                        repo_tree: want.to_string(),
                        repo_changed: c.deployed.as_deref().is_some_and(|d| d != want),
                        targets: None,
                        adopt: Vec::new(),
                    });
                }
            }
        }
    }
    Ok(Plan { actions, edited, stamps, warnings, scanned: invs.iter().map(|i| i.machine.clone()).collect() })
}

#[derive(Debug, Serialize)]
pub struct ActionResult {
    pub action: Action,
    pub ok: bool,
    pub message: String,
}

impl Action {
    pub fn machine(&self) -> &str {
        match self {
            Action::Install { machine, .. } | Action::Remove { machine, .. } => machine,
        }
    }
}

/// Run planned actions, then record `stamps`. Each action re-checks the target's hash,
/// so a stale plan fails per action instead of overwriting newer work.
pub async fn apply(cfg: &Config, actions: Vec<Action>, stamps: &[Stamp]) -> Result<Vec<ActionResult>> {
    let f = info(cfg)?;
    let mut results = Vec::new();
    for a in actions {
        let r = match &a {
            Action::Install { item: Item::Instructions, machine, location, expected, .. } => {
                ops::sync_instructions(cfg, &f.machine, FLEET_AGENTS, machine, location, expected.as_deref()).await
            }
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
    let mut skills: std::collections::BTreeMap<&str, Vec<_>> = Default::default();
    let mut files: std::collections::BTreeMap<&str, Vec<_>> = Default::default();
    for s in stamps {
        match s.item {
            Item::Skill => skills.entry(&s.machine).or_default().push((s.location.clone(), s.skill.clone(), s.tree.clone())),
            Item::Instructions => files.entry(&s.machine).or_default().push((s.location.clone(), s.tree.clone())),
        }
    }
    futures::future::join(
        futures::future::join_all(skills.iter().map(|(m, items)| ops::stamp_skills(cfg, m, items))),
        futures::future::join_all(files.iter().map(|(m, items)| ops::stamp_instructions(cfg, m, items))),
    )
    .await;
}
