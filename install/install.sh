#!/bin/sh
# Lampcode for the terminal — macOS and Linux.
#
#   curl -fsSL https://lampcode.dev/install.sh | sh
#
# Downloads lampcode-cli-<os>-<arch>.tar.gz from the latest GitHub release of
# this repository, checks it against its .sha256, unpacks it into
# ~/.lampcode/cli and writes a `lampcode` command into ~/.local/bin. It brings
# its own Node, so nothing needs installing first. Nothing outside those two
# places is touched, and a download that does not match its checksum installs
# nothing.
#
# Settings, all optional:
#   LAMPCODE_INSTALL_DIR   where the program goes   (default ~/.lampcode/cli)
#   LAMPCODE_BIN_DIR       where the command goes   (default ~/.local/bin)
#   LAMPCODE_DOWNLOAD_BASE where releases are read  (default the latest GitHub release)
#   LAMPCODE_ARCHIVE_DIR   install from a folder holding the archive instead of downloading
set -eu

REPO="thefani1122-source/Lampcode"
BASE="${LAMPCODE_DOWNLOAD_BASE:-https://github.com/$REPO/releases/latest/download}"
DEST="${LAMPCODE_INSTALL_DIR:-$HOME/.lampcode/cli}"
BIN_DIR="${LAMPCODE_BIN_DIR:-$HOME/.local/bin}"

say() { printf '%s\n' "$*"; }
fail() { printf 'lampcode install: %s\n' "$*" >&2; exit 1; }

os=$(uname -s)
arch=$(uname -m)
case "$os" in
  Linux) os=linux ;;
  Darwin) os=mac ;;
  MINGW*|MSYS*|CYGWIN*) fail "this is the macOS and Linux installer. On Windows, in PowerShell: irm https://lampcode.dev/install.ps1 | iex" ;;
  *) fail "there is no Lampcode build for $os." ;;
esac
case "$arch" in
  x86_64|amd64) arch=x64 ;;
  arm64|aarch64) arch=arm64 ;;
  *) fail "there is no Lampcode build for the $arch processor." ;;
esac
# A shell running under Rosetta on Apple silicon reports x86_64; the native build is faster.
if [ "$os" = mac ] && [ "$arch" = x64 ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || echo 0)" = 1 ]; then
  arch=arm64
fi
if [ "$os" = linux ] && [ "$arch" = arm64 ]; then
  fail "there is no Lampcode build for Linux on arm64 yet."
fi

name="lampcode-cli-$os-$arch"
file="$name.tar.gz"
tmp=$(mktemp -d "${TMPDIR:-/tmp}/lampcode-install.XXXXXX")
trap 'rm -rf "$tmp"' EXIT INT TERM

fetch() {
  if [ -n "${LAMPCODE_ARCHIVE_DIR:-}" ]; then
    [ -f "$LAMPCODE_ARCHIVE_DIR/$1" ] || fail "$LAMPCODE_ARCHIVE_DIR/$1 does not exist."
    cp "$LAMPCODE_ARCHIVE_DIR/$1" "$2"
  elif command -v curl >/dev/null 2>&1; then
    curl -fsSL "$BASE/$1" -o "$2" || fail "could not download $BASE/$1"
  elif command -v wget >/dev/null 2>&1; then
    wget -q "$BASE/$1" -O "$2" || fail "could not download $BASE/$1"
  else
    fail "neither curl nor wget is installed."
  fi
}

say "Downloading $file …"
fetch "$file" "$tmp/$file"
fetch "$file.sha256" "$tmp/$file.sha256"

want=$(cut -d ' ' -f 1 < "$tmp/$file.sha256")
if command -v sha256sum >/dev/null 2>&1; then
  have=$(sha256sum "$tmp/$file" | cut -d ' ' -f 1)
elif command -v shasum >/dev/null 2>&1; then
  have=$(shasum -a 256 "$tmp/$file" | cut -d ' ' -f 1)
else
  fail "no sha256sum or shasum to check the download with, so nothing was installed."
fi
[ -n "$want" ] && [ "$want" = "$have" ] || fail "the download does not match its checksum, so nothing was installed."

mkdir -p "$tmp/unpack"
tar -xzf "$tmp/$file" -C "$tmp/unpack" || fail "the archive could not be unpacked, so nothing was installed."
[ -x "$tmp/unpack/$name/node/node" ] && [ -f "$tmp/unpack/$name/lib/bin.js" ] || fail "the archive is not a Lampcode build, so nothing was installed."

# Replace the old program only once the new one is fully unpacked beside it.
mkdir -p "$(dirname "$DEST")"
rm -rf "$DEST.new"
mv "$tmp/unpack/$name" "$DEST.new"
rm -rf "$DEST"
mv "$DEST.new" "$DEST"

# The command: a two-line script with the install path written in, so it works
# from any folder and through any symlink.
mkdir -p "$BIN_DIR"
q=$(printf '%s' "$DEST" | sed "s/'/'\\\\''/g")
{
  printf '#!/bin/sh\n'
  printf "exec '%s/node/node' '%s/lib/bin.js' \"\$@\"\n" "$q" "$q"
} > "$BIN_DIR/lampcode"
chmod 755 "$BIN_DIR/lampcode"

version=$("$BIN_DIR/lampcode" --version 2>/dev/null) || fail "installed, but $BIN_DIR/lampcode did not start."
say "✓ Lampcode $version is installed: $BIN_DIR/lampcode"

case ":$PATH:" in
  *":$BIN_DIR:"*)
    found=$(command -v lampcode 2>/dev/null || true)
    if [ -n "$found" ] && [ "$found" != "$BIN_DIR/lampcode" ]; then
      say "! Another program named lampcode comes first on your PATH: $found"
      say "  Remove it, or put $BIN_DIR earlier in your PATH."
    fi
    ;;
  *)
    say "! $BIN_DIR is not on your PATH. Add this line to your shell's startup file (~/.zshrc or ~/.bashrc):"
    say "    export PATH=\"$BIN_DIR:\$PATH\""
    ;;
esac
say "Open a project folder and run: lampcode"
