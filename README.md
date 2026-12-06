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
- **Instructions**: every global `CLAUDE.md` / `AGENTS.md` per machine, with a token estimate,
  preview, edit and diff.

Every write checks that the target still has the hash from the last scan (otherwise it reports
a conflict and writes nothing), backs the old version up to
`~/.local/state/harness-manager/backups/<timestamp>/` on that machine, and replaces the file
via a temp file and rename (writing through symlinks).

## Install

Supported: **Arch Linux** and **macOS** (other Linux distributions should work too).

Requirements:

- Rust (stable) and Node.js 20+ with pnpm
- Arch: `sudo pacman -S --needed webkit2gtk-4.1 base-devel curl wget file openssl libappindicator-gtk3 librsvg`
- macOS: Xcode Command Line Tools (`xcode-select --install`)

```sh
git clone https://github.com/VictorHendricus/harness-manager.git
cd harness-manager
./install.sh
```

What `install.sh` installs for the current user:

| | Linux | macOS |
|---|---|---|
| App | `~/.local/bin/harness-manager` + desktop entry and icon in `~/.local/share` | `~/Applications/Harness Manager.app` |
| CLI | `~/.local/bin/hm` | `~/.local/bin/hm` |

### Updates

Updates come from [GitHub Releases](https://github.com/VictorHendricus/harness-manager/releases). At startup the app
asks GitHub for the newest release; when it is newer than the running version, the sidebar shows **Update available**
with a **more** link to the release notes. **Update** builds that release's tag from a clean clone in
`~/.cache/harness-manager/src` (kept between updates, so later builds are faster), installs it, and offers a restart.
From the terminal: `hm update` checks and `hm update --install` installs.

Pre-releases (betas) are skipped unless you opt in, in `~/.config/harness-manager/config.toml`:

```toml
[updates]
prereleases = true
```

`./install.sh --update` is for development. It pulls `main` into the checkout you run it from and installs that,
including unreleased commits. `./install.sh --uninstall` removes what was installed and leaves your config alone.

The app runs `ssh`, `git` and (for skills.sh installs) `npx` itself. A macOS app started from Finder does not
get your shell's `PATH`, so Node is looked up in Homebrew, mise, volta, nvm and bun locations.

## Setup

`~/.config/harness-manager/config.toml`:

```toml
[[machines]]
id = "laptop"          # no `ssh` = this machine

[[machines]]
id = "server"
ssh = "server"         # alias from ~/.ssh/config, or user@host
```

Remote machines need only `sh`, coreutils, `tar` and `base64`; nothing gets installed on them.
SSH runs through the system `ssh` with `BatchMode=yes` and a ControlMaster socket, so keys must
be loaded in an agent. If `SSH_AUTH_SOCK` is unset (e.g. a compositor started from a TTY), the
app falls back to common agent sockets (`gcr/ssh`, `keyring/ssh`, `ssh-agent.socket`, gpg-agent).

## Fleet repo

Optionally, a git repo (the *fleet repo*) defines which skills every machine should have:

```toml
[fleet]
path = "~/agent-skills"  # checkout on the fleet machine, relative to $HOME
# skills = "skills"      # folder inside the repo
# machine = "laptop"     # where the checkout lives (default: the first machine without ssh)
```

A skill targets machines through its frontmatter, `metadata.machines: [server]` (also accepted: `machine:` and
comma-separated strings). No targets means every machine. Machines match by id or label, case-insensitively.

The Skills view compares every installed copy with the repo copy:
✓ matches · ≠ edited on the machine · + missing (Deploy installs it) · − installed on a machine the skill
does not target (Deploy removes it) · hatched: not for this machine · dot: installed but not in the repo.

- **Deploy…** scans every machine and shows a plan (install / update / remove) to confirm. Each installed harness
  that cannot already see the skill gets it in its own skills folder. Every write is backed up first.
- **Add to fleet** copies a local-only skill into the repo with the chosen targets, then commits, pushes and deploys.
- On an edited copy: **Pull into repo** (that version becomes the repo version, then commit & deploy) or
  **Reset to repo**.
- **Commit…** shows the diff and commits only the skills folder. **Pull** / **Push** appear when the checkout is
  behind or ahead of its upstream.

CLI: `hm fleet` (status + dry-run plan), `hm deploy [skill]` (apply the plan).

## Installing skills from skills.sh

**Install skills…** in the fleet bar searches the open registry at skills.sh. You can also enter a source directly: `owner/repo`, `owner/repo@skill` or a GitHub URL.

- **Fetch.** This runs the pinned `skills` CLI (`npx skills@1.9.0 add … --copy`) on the fleet machine, inside a staging folder under `~/.cache/harness-manager/registry/`. Nothing is installed into a harness, and staging folders are removed after 12 hours. Every skill is listed with its SKILL.md and lint results, so you can review it first.
- **Add to repo or commit.** The skills you choose are copied into the fleet repo with their targets, and their origin is recorded as `metadata.source` and `metadata.source_tree`. From there they deploy like any other fleet skill.
- **Check for updates.** For a skill installed this way, the drawer shows **Check for updates…**. It fetches the source again and marks the skill "update available" when upstream has changed.

Node.js must be available on the fleet machine. The app looks in mise, volta, nvm, bun and `/usr/local/bin`, even when it was launched without a login shell. From the terminal, `hm find <query>` and `hm fetch <source>` run the search and the staging step without importing anything.

## Development

### Releasing

```sh
scripts/release.sh 0.3.0          # stable: every installed app offers it
scripts/release.sh 0.3.0-beta.1   # pre-release: only apps with prereleases = true
```

The script bumps the version in `package.json`, `tauri.conf.json` and `Cargo.toml`, commits, tags `v<version>`, pushes,
and creates the GitHub Release with notes generated from the commits since the previous release.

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

## Architecture

```
src/                    React UI (CodeMirror 6 editor + merge view, marked + DOMPurify)
src-tauri/src/
  config.rs             machines from config.toml
  host.rs               transport: run a POSIX script locally (`sh -s`) or via `ssh dest sh -s`
  harness/              one adapter per harness: where it reads instructions and skills
    claude.rs codex.rs opencode.rs
  scan.rs               builds one scan script per machine (one round trip), parses records
  skill.rs              frontmatter parsing and lints
  ops.rs                hash-checked writes, folder sync, file listing
  lib.rs                Tauri commands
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
