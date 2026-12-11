# Agent notes

## Releasing

- `main` only accepts changes through merged PRs (ruleset "Owner-only merges"). Never push to `main` directly. Only the owner merges PRs and cuts releases.
- Merging a PR never releases anything. A release happens only when the owner asks for one.
- To release, use `scripts/release.sh <version>` (e.g. `0.9.0`, or `0.9.0-beta.1` for a pre-release). It takes two runs of the same command:
  1. On an up-to-date `main`, the first run opens a version-bump PR "Release v<version>". The owner merges it, then `git pull`.
  2. The second run tags the merge commit and creates the GitHub Release, which triggers the Linux and macOS builds.
- Don't hand-tag or hand-create releases, and don't bump versions outside this flow.
