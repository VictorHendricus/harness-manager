#!/bin/sh
# Install Harness Manager for the current user.
#
#   curl -fsSL https://raw.githubusercontent.com/VictorHendricus/harness-manager/main/install.sh | sh
#       download the latest release build (Linux x86_64, macOS)
#   curl -fsSL …/install.sh | sh -s -- --version v0.3.0
#       a specific release
#
# Inside a clone of the repository:
#   ./install.sh              build this checkout from source
#   ./install.sh --update     git pull --ff-only, then build from source (development)
#   ./install.sh --binary     download the release build instead of building
#   ./install.sh --uninstall  remove the installed files (config is kept)
#
# Installs: Linux  ~/.local/bin/harness-manager + desktop entry and icon
#           macOS  ~/Applications/Harness Manager.app
#           both   ~/.local/bin/hm (CLI). PREFIX overrides ~/.local.
set -eu

REPO=VictorHendricus/harness-manager
PREFIX=${PREFIX:-"$HOME/.local"}
BIN="$PREFIX/bin"
SHARE=${XDG_DATA_HOME:-"$HOME/.local/share"}
OS=$(uname -s)
APPS="$HOME/Applications"
APP="$APPS/Harness Manager.app"
DESKTOP="$SHARE/applications/harness-manager.desktop"
ICON="$SHARE/icons/hicolor/128x128/apps/harness-manager.png"

if [ -t 1 ] && [ -z "${NO_COLOR:-}" ]; then
  say() { printf '\033[1m==>\033[0m %s\n' "$*"; }
else
  say() { printf '==> %s\n' "$*"; }
fi
die() { echo "error: $*" >&2; exit 1; }
need() { command -v "$1" >/dev/null 2>&1 || die "$1 is required"; }

mode=""; version=""; update=""
while [ $# -gt 0 ]; do
  case "$1" in
    --binary) mode=binary ;;
    --source) mode=source ;;
    --version) [ $# -ge 2 ] || die "--version needs a tag"; version=$2; shift ;;
    --update) update=1 ;;
    --uninstall)
      rm -f "$BIN/harness-manager" "$BIN/hm" "$DESKTOP" "$ICON"
      rm -rf "$APP"
      say "Removed. Config in ~/.config/harness-manager was left in place."
      exit 0 ;;
    -h|--help) sed -n '2,19p' "$0" 2>/dev/null || echo "see https://github.com/$REPO"; exit 0 ;;
    *) die "unknown option $1 (try --help)" ;;
  esac
  shift
done

# A clone of the repo next to this script means a source install by default.
SRC=""
if [ -f "$0" ] && [ -f "$(dirname "$0")/src-tauri/Cargo.toml" ]; then
  SRC=$(cd "$(dirname "$0")" && pwd)
fi
[ -n "$mode" ] || mode=$([ -n "$SRC" ] && echo source || echo binary)
[ "$mode" = source ] && [ -z "$SRC" ] && die "--source needs a clone: git clone https://github.com/$REPO"

# Copy to a temp name and rename, so a running instance keeps working.
put() { install -m 755 "$1" "$2.new.$$" && mv -f "$2.new.$$" "$2"; }

# install_files <app binary or .app bundle> <hm binary> <128px icon>
install_files() {
  mkdir -p "$BIN"
  put "$2" "$BIN/hm"
  if [ "$OS" = Darwin ]; then
    say "Installing to $APP"
    mkdir -p "$APPS"
    rm -rf "$APP.new"
    cp -R "$1" "$APP.new"
    rm -rf "$APP"; mv "$APP.new" "$APP"
    xattr -dr com.apple.quarantine "$APP" 2>/dev/null || :
  else
    say "Installing to $BIN"
    put "$1" "$BIN/harness-manager"
    mkdir -p "$(dirname "$DESKTOP")" "$(dirname "$ICON")"
    install -m 644 "$3" "$ICON"
    cat > "$DESKTOP" <<DESK
[Desktop Entry]
Type=Application
Name=Harness Manager
Comment=Manage AGENTS.md, CLAUDE.md and skills across machines
Exec=$BIN/harness-manager
Icon=harness-manager
Terminal=false
Categories=Development;
DESK
    command -v update-desktop-database >/dev/null 2>&1 && update-desktop-database -q "$(dirname "$DESKTOP")" || :
    if command -v ldd >/dev/null 2>&1 && ldd "$BIN/harness-manager" 2>/dev/null | grep -q "not found"; then
      say "Missing system libraries:"
      ldd "$BIN/harness-manager" | grep "not found" | sed 's/^/    /'
      echo "    Arch: sudo pacman -S --needed webkit2gtk-4.1    Debian/Ubuntu: sudo apt install libwebkit2gtk-4.1-0"
    fi
  fi
}

if [ "$mode" = binary ]; then
  need curl; need tar
  case "$OS-$(uname -m)" in
    Linux-x86_64) asset=harness-manager-linux-x86_64.tar.gz ;;
    Darwin-*) asset=harness-manager-macos-universal.tar.gz ;;
    *) die "no prebuilt build for $OS $(uname -m); clone the repo and run ./install.sh to build from source" ;;
  esac
  if [ -n "$version" ]; then
    url="https://github.com/$REPO/releases/download/$version/$asset"
  else
    url="https://github.com/$REPO/releases/latest/download/$asset"
  fi
  tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
  say "Downloading ${version:-the latest release}"
  curl -fsSL -o "$tmp/hm.tar.gz" "$url" || die "download failed: $url"
  tar xzf "$tmp/hm.tar.gz" -C "$tmp"
  d="$tmp/harness-manager"
  if [ "$OS" = Darwin ]; then
    install_files "$d/Harness Manager.app" "$d/hm" ""
  else
    install_files "$d/harness-manager" "$d/hm" "$d/harness-manager.png"
  fi
else
  cd "$SRC"
  if [ -n "$update" ]; then
    say "Pulling latest changes"
    git pull --ff-only
  fi
  need cargo; need pnpm
  say "Installing JS dependencies"
  pnpm install --frozen-lockfile
  say "Building (release)"
  # Build hm first: the macOS bundler packs every binary of the crate.
  ( cd src-tauri && cargo build --release --bin hm )
  if [ "$OS" = Darwin ]; then
    pnpm tauri build --bundles app
  else
    pnpm tauri build --no-bundle
  fi
  if [ "$OS" = Darwin ]; then
    install_files "src-tauri/target/release/bundle/macos/Harness Manager.app" src-tauri/target/release/hm ""
  else
    install_files src-tauri/target/release/harness-manager src-tauri/target/release/hm src-tauri/icons/128x128.png
  fi
fi

case ":$PATH:" in *":$BIN:"*) ;; *) say "Note: $BIN is not on your PATH" ;; esac
say "Installed $("$BIN/hm" version 2>/dev/null || echo)"
