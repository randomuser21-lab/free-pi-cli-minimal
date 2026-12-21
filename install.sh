#!/usr/bin/env bash
# Fast installer for the free-pi-cli-minimal fork: one curl request, no npm, no Node.
# Usage: curl -fsSL https://raw.githubusercontent.com/randomuser21-lab/free-pi-cli-minimal/main/install.sh | bash
set -euo pipefail

REPO="randomuser21-lab/free-pi-cli-minimal"
BASE="${FREEPI_INSTALL_BASE_URL:-https://github.com/$REPO/releases/latest/download}"

die() {
  echo "install.sh: $*" >&2
  exit 1
}

os="$(uname -s)"
case "$os" in
  Linux) os=linux ;;
  Darwin) os=darwin ;;
  *) die "unsupported OS: $os (Linux and macOS only)" ;;
esac

arch="$(uname -m)"
case "$arch" in
  x86_64|amd64) arch=x64 ;;
  aarch64|arm64) arch=arm64 ;;
  *) die "unsupported CPU: $arch" ;;
esac

asset="free-pi-cli-$os-$arch.gz"

command -v curl >/dev/null 2>&1 || die "curl is required"
command -v gzip >/dev/null 2>&1 || die "gzip is required"

# Install folder: explicit dir, then the folder of an existing free-pi-cli on PATH
# (so the new binary replaces it), then /usr/local/bin if writable, else ~/.local/bin.
if [ -n "${FREEPI_INSTALL_DIR:-}" ]; then
  dir="$FREEPI_INSTALL_DIR"
  mkdir -p "$dir"
elif existing="$(command -v free-pi-cli 2>/dev/null)" && [ -w "$(dirname "$existing")" ]; then
  dir="$(dirname "$existing")"
elif [ -w /usr/local/bin ]; then
  dir=/usr/local/bin
else
  dir="$HOME/.local/bin"
  mkdir -p "$dir"
fi
[ -w "$dir" ] || die "cannot write to $dir (set FREEPI_INSTALL_DIR to a writable folder on your PATH)"

target="$dir/free-pi-cli"
tmp="$dir/.free-pi-cli.$$.tmp"
trap 'rm -f "$tmp"' EXIT

echo "Downloading $asset..."
curl -fsSL --retry 3 --retry-delay 1 --connect-timeout 15 "$BASE/$asset" | gzip -dc > "$tmp" \
  || die "download or decompression failed"

chmod 755 "$tmp"
mv -f "$tmp" "$target"
trap - EXIT

case ":$PATH:" in
  *":$dir:"*) ;;
  *) echo "Note: add $dir to PATH: export PATH=\"$dir:\$PATH\"" ;;
esac
echo "Installed $target"
