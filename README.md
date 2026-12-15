<img src="assets/icon.svg" width="64" height="64" alt="">

# harness-manager

A desktop app (Tauri 2 + React) for reviewing and editing the global instruction files
(`AGENTS.md`, `CLAUDE.md`) and skills of coding-agent harnesses across several machines over SSH.

Supported harnesses: **Claude Code**, **Codex**, **OpenCode**, **Antigravity** (app, IDE and `agy` CLI).

## What it does

- **Skills matrix**: one row per skill and one column per machine × harness. With a fleet repo,
  every copy is compared with the repo version (see below); without one, drifted copies are
  tagged with variant letters. Copies managed by another tool (a `.<owner>-managed-skills.json`
  manifest) and lint problems are flagged.
- **Skill detail**: rendered preview, edit `SKILL.md`, side-by-side diff with any other copy,
  file browser, and **Copy to…**, which pushes the whole skill folder to other machines or directories.
- **New skill** (button above the matrix): write a skill (name, description, instructions) and tick the
  folders to install it in: any machine's harness folders, and the fleet repo. It never overwrites an
  existing skill.
- **Select several skills** (checkboxes in the matrix; shift-click selects a range): a bar at the bottom offers
  **Add to…**, which copies every selected skill into the folders you tick on any machine (copies already there are
  kept unless you choose to overwrite those that differ), and **Remove from…**, which deletes them from the folders
  you tick. Ticking a machine's name ticks all its folders. **Share…** saves the selected skills into one
  `.skillstack` file (see [Sharing skills](#sharing-skills-as-a-stack)).
- **Install stack…** (button above the matrix, or from **Install skills…**): open a `.skillstack` file someone
  sent you, review its skills and tick the folders to install them in.
- **Delete** (trash icon in the skill detail): pick which copies to delete, on which machines. Each folder is
  backed up first; a copy that changed since the last scan is skipped.
- **Instructions**: every global `CLAUDE.md` / `AGENTS.md` per machine, with a token estimate,
  preview, edit and diff.
- **Sync to…** (instruction file header, or **Save & sync…** in the editor): overwrite other instruction
  files with this one. Tick which ones, on any machine; each row shows whether it differs (with a
  diff) or is missing and will be created. Files at the same path are ticked to begin with.

Every write checks that the target still has the hash from the last scan (otherwise it reports
a conflict and writes nothing), backs the old version up to
`~/.local/state/harness-manager/backups/<timestamp>/` on that machine (the newest 10 are kept), and replaces the file
via a temp file and rename (writing through symlinks).

## Install

Supported: **Arch Linux** (x86_64) and **macOS** (Apple Silicon and Intel). Other Linux distributions should work too.

```sh
curl -fsSL https://raw.githubusercontent.com/VictorHendricus/harness-manager/main/install.sh | sh
```

This downloads the latest release build. On Linux the app needs WebKitGTK, which most desktops already have
(Arch: `sudo pacman -S --needed webkit2gtk-4.1`). macOS needs nothing extra.

| | Linux | macOS |
|---|---|---|
| App | `~/.local/bin/harness-manager` + desktop entry and icon in `~/.local/share` | `~/Applications/Harness Manager.app` |
| CLI | `~/.local/bin/hm` | `~/.local/bin/hm` |

A specific version: `… | sh -s -- --version v0.3.0`. Uninstall: `… | sh -s -- --uninstall` (your config is kept).

### From source

Needs Rust (stable), Node.js 20+ with pnpm, and the
[Tauri system dependencies](https://v2.tauri.app/start/prerequisites/)
(Arch: `sudo pacman -S --needed webkit2gtk-4.1 base-devel curl wget file openssl libappindicator-gtk3 librsvg`;
macOS: `xcode-select --install`).

```sh
git clone https://github.com/VictorHendricus/harness-manager.git
cd harness-manager
./install.sh            # builds this checkout and installs it
./install.sh --update   # later: pull main and rebuild (includes unreleased commits)
```

### Updates

Updates come from [GitHub Releases](https://github.com/VictorHendricus/harness-manager/releases). At startup the app
asks GitHub for the newest release; when it is newer than the running version, the sidebar shows **Update available**
with a **more** link to the release notes. **Update** downloads that release's build, installs it, and offers a
restart. (If a release has no build for your platform, it builds the tag from source in `~/.cache/harness-manager/src`.)
From the terminal: `hm update` checks and `hm update --install` installs.

Pre-releases (betas) are skipped unless you opt in, in `~/.config/harness-manager/config.toml`:

```toml
[updates]
prereleases = true
```

The app runs `ssh`, `git` and (for skills.sh installs) `npx` itself. A macOS app started from Finder does not
get your shell's `PATH`, so Node is looked up in Homebrew, mise, volta, nvm and bun locations.

## Give to your agent

Paste this to a coding agent (Claude Code, Codex, OpenCode, …) on the machine you will run the app from:

````text
Set up Harness Manager (https://github.com/VictorHendricus/harness-manager) for me:

1. Install it: curl -fsSL https://raw.githubusercontent.com/VictorHendricus/harness-manager/main/install.sh | sh
   On Linux, if it reports missing libraries, install WebKitGTK 4.1 with the system package manager
   (Arch: pacman -S --needed webkit2gtk-4.1) and ask me before using sudo.
2. Find the machines to manage: this one, plus hosts in ~/.ssh/config. Show me the list and ask which to include.
   For each remote one, check that `ssh -o BatchMode=yes <host> true` works without a password prompt.
   Do not change SSH keys, sshd or firewall settings.
3. Write ~/.config/harness-manager/config.toml: one [[machines]] entry per machine, `id` = short name,
   `ssh` = the ~/.ssh/config alias (omit `ssh` for this machine). Example:
     [[machines]]
     id = "laptop"
     [[machines]]
     id = "server"
     ssh = "server"
4. Ask me whether I keep a git repo of skills to sync across machines. If yes, add
     [fleet]
     path = "~/<repo path relative to home>"
   (skills live in its `skills/` folder; see the "Fleet repo" section of the README).
5. Verify with `hm scan` (every machine listed, harnesses detected) and, if a fleet repo is set, `hm fleet`
   (a dry run: it changes nothing). Report what it found. Do not run `hm deploy` without asking me.
6. Tell me how to open the app (Harness Manager in the app launcher, or `harness-manager`).
````

## Setup

`~/.config/harness-manager/config.toml`:

```toml
[[machines]]
id = "laptop"          # no `ssh` = this machine

[[machines]]
id = "server"
ssh = "server"         # alias from ~/.ssh/config, or user@host
```

Instead of editing the file, click **+** next to *Machines* in the sidebar. The app lists the hosts in
`~/.ssh/config` (following `Include`), connects to each over SSH, shows which harnesses it found, and
**Add** appends the machine to `config.toml` (your comments and other settings are kept). A host you have
not named in ssh config can be checked by typing `user@host`. Only hosts that answer without a password
prompt can be added.

Remote machines need only `sh`, coreutils, `tar` and `base64`; nothing gets installed on them.
SSH runs through the system `ssh` with `BatchMode=yes` and a ControlMaster socket, so keys must
be loaded in an agent. If `SSH_AUTH_SOCK` is unset (e.g. a compositor started from a TTY), the
app falls back to common agent sockets (`gcr/ssh`, `keyring/ssh`, `ssh-agent.socket`, gpg-agent).

## Fleet repo

Optionally, a git repo (the *fleet repo*) defines which skills every machine should have, and the global
instructions every agent should follow:

```toml
[fleet]
path = "~/agent-skills"  # checkout on the fleet machine, relative to $HOME
# skills = "skills"      # folder inside the repo
# agents = "agents"      # folder inside the repo with the global instructions file, AGENTS.md
# machine = "laptop"     # where the checkout lives (default: the first machine without ssh)
```

A skill targets machines through its frontmatter, `metadata.machines: [server]` (also accepted: `machine:` and
comma-separated strings). No targets means every machine. Machines match by id or label, case-insensitively.

The Skills view compares every installed copy with the repo copy:
✓ matches · ↻ an older repo version (Deploy updates it) · ≠ edited on the machine (Deploy leaves it alone) ·
\+ missing (Deploy installs it) · − installed on a machine the skill does not target (Deploy removes it) ·
hatched: not for this machine · dot: installed but not in the repo.

Each deploy writes a `.hm-deployed` file into the skill folder with the version it installed. That is how an
edit made on a machine (by you or an agent) is told apart from a copy the repo has moved past. Copies deployed
before this existed have no record, so the first time they differ they show as edited.

- **Deploy…** scans every machine and shows a plan (install / update / remove) to confirm. Each installed harness
  that cannot already see the skill gets it in its own skills folder. Every write is backed up first.
  Copies edited on a machine are listed separately, set to **Keep**. Pick **Use everywhere** to make that copy
  the repo version (committed, then deployed to the other copies), or **Overwrite** to replace it.
- **Add to fleet** copies a local-only skill into the repo with the chosen targets, then commits, pushes and deploys.
- On an edited copy: **Use this version everywhere…** (the Deploy dialog, preset to that copy) or **Reset to repo**.
- **Global instructions.** `AGENTS.md` in the repo's agents folder (`agents/AGENTS.md`) is deployed like one more
  skill: **Deploy…** writes it to the global instructions file of every installed harness (`~/.claude/CLAUDE.md`,
  `~/.codex/AGENTS.md`, `~/.config/opencode/AGENTS.md`, `~/.gemini/config/AGENTS.md`), after the same plan,
  backup and edited-copy checks. It has no per-machine targets and is never removed. The repo copy shows in the
  Instructions view on the fleet machine; **Sync to…** on any instructions file overwrites it (or creates it),
  and an edited machine copy can be made the repo version with **Use everywhere** in the Deploy dialog. Without
  an `agents/AGENTS.md` nothing changes. Deploy stamps for these files are kept in
  `~/.local/state/harness-manager/deployed/`, one per location.
- **Commit…** shows the diff and commits only the skills and agents folders. **Pull** / **Push** appear when the checkout is
  behind or ahead of its upstream.

CLI: `hm fleet` (status + dry-run plan), `hm deploy [skill]` (apply the plan; edited copies are skipped and
listed), `hm promote <skill> <machine>[:<location>]` (make that copy the repo version, commit, deploy).
Use `AGENTS.md` as the name for the global instructions: `hm deploy AGENTS.md`, `hm promote AGENTS.md laptop:claude-md`.

## Installing skills from skills.sh

**Install skills…** in the fleet bar searches the open registry at skills.sh. You can also enter a source directly: `owner/repo`, `owner/repo@skill` or a GitHub URL.

- **Fetch.** This runs the pinned `skills` CLI (`npx skills@1.9.0 add … --copy`) on the fleet machine, inside a staging folder under `~/.cache/harness-manager/registry/`. Nothing is installed into a harness, and staging folders are removed after 12 hours. Every skill is listed with its SKILL.md and lint results, so you can review it first.
- **Add to repo or commit.** The skills you choose are copied into the fleet repo with their targets, and their origin is recorded as `metadata.source` and `metadata.source_tree`. From there they deploy like any other fleet skill.
- **Check for updates.** **Check for updates…** in the fleet bar fetches the source of every tracked skill (each source once) and lists which ones changed upstream, with a diff of the repo copy against the new version. Tick the ones to take: each replaces the repo copy (backed up first), keeps the machines it installs on, then commits and deploys like any other change. The skill drawer's **Check for updates…** does the same for one skill.
- **Track a skill installed some other way.** A repo skill you copied by hand has no `metadata.source`, so nothing can check it. Its drawer shows **Track upstream…**: enter the source, and the app compares it with the repo copy (ignoring the metadata it writes itself) and records the source without changing any file. An identical copy counts as up to date; one that differs is offered the upstream version at the next check.

Node.js must be available on the fleet machine. The app looks in mise, volta, nvm, bun and `/usr/local/bin`, even when it was launched without a login shell. From the terminal, `hm find <query>` and `hm fetch <source>` run the search and the staging step without importing anything.

The same from the terminal:

```sh
hm outdated                          # which tracked skills have a new version upstream (changes nothing)
hm upgrade [--deploy] [skill...]     # update them in the repo, commit (and push), and with --deploy install them
hm track <skill> <source>            # record where a repo skill comes from, e.g. hm track frontend-design anthropics/skills
```

`hm upgrade` and `hm track` commit only when the repo's skills folder had no uncommitted changes before; otherwise they leave their change uncommitted next to yours.

## Sharing skills as a stack

Select some skills and press **Share…** to save them into one file, by default
`~/Downloads/<name>.skillstack`. Send it any way you like: chat, mail, a USB stick. No GitHub or registry is
involved. The file is JSON: a name, an optional note, and every file of each skill folder (base64, with the
executable bit), except dotfiles. A skill that contains a symlink cannot be shared, because the link would be
lost; copy the file into the skill first. Check the skills for keys or private notes before you send them.

The other person presses **Install stack…** and picks the file. The app checks it first: it refuses paths that
leave the skill folder, hidden files, file names that differ only in case, and skills without a `SKILL.md`, and
caps the size at 64 MB. Then it lists the skills with their SKILL.md as plain text, whether each one is new or already installed, and the folders to install them
into on any machine. Installing follows the same rules as every other write here. A copy that is already there
is kept unless you choose to overwrite it, overwritten folders are backed up first, and a folder that changed
since the last scan is skipped.

## Development

```sh
pnpm install
pnpm tauri dev                     # run the app with hot reload
pnpm tauri build --no-bundle       # release binary: src-tauri/target/release/harness-manager
pnpm tauri build                   # .deb / .rpm / AppImage

cd src-tauri
cargo test                         # includes write-path tests against a throwaway $HOME
cargo run --bin hm -- scan         # CLI: per-machine inventory
cargo run --bin hm -- drift        # CLI: skills whose copies differ
```

### Releasing

```sh
scripts/release.sh 0.3.0          # stable: every installed app offers it
scripts/release.sh 0.3.0-beta.1   # pre-release: only apps with prereleases = true
```

`main` only accepts merged PRs, so a release takes two runs of the same command. The first run bumps the version in
`package.json`, `tauri.conf.json` and `Cargo.toml` on a branch and opens a PR; merge it and `git pull`. The second run
tags `v<version>` and creates the GitHub Release with notes generated from the commits since the previous release. Publishing the release
starts the `release` workflow, which builds the Linux and macOS archives and attaches them to it (about 10 minutes);
until then the app falls back to building from source.

### Landing page

`site/` is the project's landing page: static files with no build step. The `Landing page` workflow publishes it to
GitHub Pages when `site/` changes on `main`. To preview it locally, run `python3 -m http.server -d site`. It can also
be hosted on Cloudflare Pages with `npx wrangler pages deploy site`.

## Architecture

```
src/                    React UI (CodeMirror 6 editor + merge view, marked + DOMPurify)
src-tauri/src/
  config.rs             machines from config.toml; appends a new machine to it
  discover.rs           hosts from ~/.ssh/config (the Add machines dialog)
  host.rs               transport: run a POSIX script locally (`sh -s`) or via `ssh dest sh -s`
  harness/              one adapter per harness: where it reads instructions and skills
    claude.rs codex.rs opencode.rs antigravity.rs
  scan.rs               builds one scan script per machine (one round trip), parses records
  skill.rs              frontmatter parsing and lints
  ops.rs                hash-checked writes, folder sync, file listing
  lib.rs                Tauri commands
  registry.rs           skills.sh search, staging fetch and import
  stack.rs              .skillstack export, preview and install
  update.rs             release check and self-update
  bin/hm.rs             CLI companion
```

### Adding a harness

Create `src-tauri/src/harness/<name>.rs` implementing `HarnessAdapter`: id, display name,
binary names, and `global_locations()`. Then register it in `harness::all()`. A location is an
`id`, a path relative to `$HOME`, and a kind (`Instructions` or `SkillsDir`). Use an existing id
to mark a directory that several harnesses read (e.g. OpenCode reading `~/.claude/skills` as
`Compat`). The scanner, matrix and write paths pick it up automatically.

## Not yet

Project-level (per-repo) instruction files and skills, Claude Code plugin skills, OpenCode
`opencode.json` `instructions` entries, an effective-context view, and creating skills from scratch.

## License

MIT, see [LICENSE](LICENSE).
