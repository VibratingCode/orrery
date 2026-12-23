#!/bin/bash
# ---------------------------------------------------------------------------
#  Orrery - portable launcher
#
#  Double-click this file.
#
#  First run builds a small private Python environment for the app (needs
#  internet, about a minute). Every run after that starts straight away.
#  The environment lands in ".venv" beside this launcher when the folder is
#  writable, or in ~/Library/Application Support/Glass Apps/Orrery when it
#  is not - so this works from a USB stick or a read-only disk too.
#
#  Nothing is installed system-wide and nothing is written outside those two
#  places (beyond the app's own settings, listed in README.txt).
# ---------------------------------------------------------------------------
set -u

ROOT="$(cd "$(dirname "$0")" && pwd)"
APP="$ROOT/app"
NAME="Orrery"
CHECK='import webview, AppKit, Foundation'
SUPPORT="$HOME/Library/Application Support/Glass Apps/$NAME"

bold() { printf '\033[1m%s\033[0m\n' "$*"; }
warn() { printf '\033[33m%s\033[0m\n' "$*"; }
die()  { printf '\n\033[31m%s\033[0m\n\n' "$*"; echo "Press return to close this window."; read -r _; exit 1; }

[ -d "$APP" ] || die "Missing the 'app' folder next to this launcher. Unzip the whole folder, do not move the launcher on its own."
cd "$APP" || die "Could not enter $APP"

# An interpreter counts only if it can import everything Orrery needs.
usable() { [ -x "$1" ] && "$1" -c "$CHECK" >/dev/null 2>&1; }

PY=""

# 1. an environment a previous run already built
for v in "$ROOT/.venv/bin/python3" "$SUPPORT/venv/bin/python3"; do
    usable "$v" && { PY="$v"; break; }
done

# 2. a python already on this Mac that happens to have the pieces
if [ -z "$PY" ]; then
    for p in /Library/Frameworks/Python.framework/Versions/3.13/bin/python3 \
             /opt/homebrew/bin/python3 /usr/local/bin/python3 \
             "$(command -v python3 2>/dev/null)"; do
        usable "$p" && { PY="$p"; break; }
    done
fi

# 3. otherwise build one
if [ -z "$PY" ]; then
    bold "$NAME: first run - setting up. This happens once."

    BASE=""
    for p in /Library/Frameworks/Python.framework/Versions/3.13/bin/python3 \
             /opt/homebrew/bin/python3 /usr/local/bin/python3 \
             "$(command -v python3 2>/dev/null)" /usr/bin/python3; do
        [ -x "$p" ] || continue
        "$p" -c 'import sys; sys.exit(0 if sys.version_info[:2] >= (3, 9) else 1)' 2>/dev/null \
            && { BASE="$p"; break; }
    done
    [ -n "$BASE" ] || die "No Python 3.9 or newer found. Install one from python.org (or 'brew install python'), then double-click this launcher again."

    # Beside the app when we may write there, in Application Support when not.
    if ( : > "$ROOT/.writetest" ) 2>/dev/null; then
        rm -f "$ROOT/.writetest"; VENV="$ROOT/.venv"
    else
        mkdir -p "$SUPPORT" || die "This folder is read-only and ~/Library/Application Support is not writable either."
        VENV="$SUPPORT/venv"
        warn "Folder is read-only - putting the environment in $VENV"
    fi

    rm -rf "$VENV"
    echo "  python : $BASE"
    echo "  env    : $VENV"
    "$BASE" -m venv "$VENV" || die "Could not create the Python environment. If this Mac has never run developer tools, run 'xcode-select --install' first."
    "$VENV/bin/python3" -m pip install --upgrade pip -q 2>/dev/null
    echo "  installing dependencies..."
    "$VENV/bin/python3" -m pip install -r "$ROOT/requirements.txt" || die "Dependency install failed. Check the internet connection and try again; the messages above say what went wrong."

    PY="$VENV/bin/python3"
    usable "$PY" || die "Setup finished but $NAME still cannot import what it needs. See the messages above."
    bold "Setup done."
fi

exec "$PY" main.py
