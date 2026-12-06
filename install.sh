#!/bin/sh
# Build and install Harness Manager for the current user.
#
#   ./install.sh              build and install
#   ./install.sh --update     git pull --ff-only, then build and install
#   ./install.sh --uninstall  remove the installed files (config is kept)
#
# Linux (Arch is the main target): installs ~/.local/bin/harness-manager plus a desktop entry.
# macOS: installs "Harness Manager.app" into ~/Applications.
# Both: the `hm` CLI goes to ~/.local/bin. PREFIX overrides ~/.local.
set -eu

cd "$(dirname "$0")"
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

case "${1:-}" in
  --uninstall)
    rm -f "$BIN/harness-manager" "$BIN/hm" "$DESKTOP" "$ICON"
    rm -rf "$APP"
    say "Removed. Config in ~/.config/harness-manager was left in place."
    exit 0 ;;
  --update)
    say "Pulling latest changes"
    git pull --ff-only ;;
  "") ;;
  *) echo "usage: $0 [--update | --uninstall]" >&2; exit 2 ;;
esac

for tool in cargo pnpm; do
  command -v "$tool" >/dev/null 2>&1 || { echo "error: $tool is required" >&2; exit 1; }
done

say "Installing JS dependencies"
pnpm install --frozen-lockfile

say "Building (release)"
if [ "$OS" = Darwin ]; then
  pnpm tauri build --bundles app
else
  pnpm tauri build --no-bundle
fi
( cd src-tauri && cargo build --release --bin hm )

# Copy to a temp name and rename, so a running instance keeps working.
put() { install -m 755 "$1" "$2.new.$$" && mv -f "$2.new.$$" "$2"; }

mkdir -p "$BIN"
put src-tauri/target/release/hm "$BIN/hm"

if [ "$OS" = Darwin ]; then
  say "Installing to $APP"
  mkdir -p "$APPS"
  rm -rf "$APP.new"
  cp -R "src-tauri/target/release/bundle/macos/Harness Manager.app" "$APP.new"
  rm -rf "$APP"; mv "$APP.new" "$APP"
  # Locally built, so no quarantine flag; clear it anyway in case the tree was downloaded.
  xattr -dr com.apple.quarantine "$APP" 2>/dev/null || :
else
  say "Installing to $BIN"
  put src-tauri/target/release/harness-manager "$BIN/harness-manager"
fi

if [ "$OS" = Linux ]; then
  mkdir -p "$(dirname "$DESKTOP")" "$(dirname "$ICON")"
  install -m 644 src-tauri/icons/128x128.png "$ICON"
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
fi

case ":$PATH:" in *":$BIN:"*) ;; *) say "Note: $BIN is not on your PATH" ;; esac
say "Installed $(git describe --always --dirty 2>/dev/null || echo)"
