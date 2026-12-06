#!/bin/sh
# Cut a release: bump the version everywhere, commit, tag, push, create the GitHub Release.
#
#   scripts/release.sh 0.3.0            stable release  -> installed apps offer it
#   scripts/release.sh 0.3.0-beta.1     pre-release     -> only apps with [updates] prereleases = true
#
# Release notes are generated from the commits since the previous release; edit them on GitHub after.
set -eu
cd "$(dirname "$0")/.."

v=${1:-}
case "$v" in
  [0-9]*.[0-9]*.[0-9]*) ;;
  *) echo "usage: $0 <version>   e.g. 0.3.0 or 0.3.0-beta.1" >&2; exit 2 ;;
esac
tag="v$v"
pre=""; case "$v" in *-*) pre="--prerelease" ;; esac

[ -z "$(git status --porcelain)" ] || { echo "error: working tree is not clean" >&2; exit 1; }
[ "$(git rev-parse --abbrev-ref HEAD)" = main ] || { echo "error: not on main" >&2; exit 1; }
git fetch --quiet origin
[ "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)" ] || { echo "error: main differs from origin/main" >&2; exit 1; }
git rev-parse -q --verify "refs/tags/$tag" >/dev/null && { echo "error: $tag already exists" >&2; exit 1; }

# Bump: package.json, tauri.conf.json, Cargo.toml (+ Cargo.lock).
V=$v perl -0pi -e 's/"version": "[^"]+"/"version": "$ENV{V}"/' package.json src-tauri/tauri.conf.json
V=$v perl -0pi -e 's/^version = "[^"]+"/version = "$ENV{V}"/m' src-tauri/Cargo.toml
( cd src-tauri && cargo update --workspace --offline --quiet )

git commit --quiet -am "Release $tag"
git tag -a "$tag" -m "$tag"
git push --quiet origin main "$tag"
gh release create "$tag" --verify-tag --generate-notes --title "$tag" $pre
