#!/usr/bin/env bash
# Fast installer for the free-pi-cli-minimal fork: git clone + Bun build, no npm.
# Usage: curl -fsSL https://raw.githubusercontent.com/randomuser21-lab/free-pi-cli-minimal/main/install.sh | bash
set -euo pipefail

REPO_URL="${FREEPI_REPO_URL:-https://github.com/randomuser21-lab/free-pi-cli-minimal.git}"
BRANCH="${FREEPI_BRANCH:-main}"
SRC_DIR="${FREEPI_SRC_DIR:-$HOME/.cache/free-pi-cli-src}"

die() {
  echo "install.sh: $*" >&2
  exit 1
}

os="$(uname -s)"
case "$os" in
  Linux|Darwin) ;;
  *) die "unsupported OS: $os (Linux and macOS only)" ;;
esac

command -v git >/dev/null 2>&1 || die "git is required"
command -v curl >/dev/null 2>&1 || die "curl is required"

# Bun is only needed to build; the installed free-pi-cli is a standalone binary.
if ! command -v bun >/dev/null 2>&1; then
  if [ ! -x "$HOME/.bun/bin/bun" ]; then
    echo "Installing Bun..."
    curl -fsSL https://bun.sh/install | bash || die "could not install Bun"
  fi
  export PATH="$HOME/.bun/bin:$PATH"
fi
command -v bun >/dev/null 2>&1 || die "bun is not on PATH after install"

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

echo "Fetching source ($REPO_URL)..."
if [ -d "$SRC_DIR/.git" ]; then
  git -C "$SRC_DIR" fetch --depth 1 origin "$BRANCH" >/dev/null 2>&1 \
    && git -C "$SRC_DIR" reset --hard --quiet FETCH_HEAD \
    || { rm -rf "$SRC_DIR"; git clone --depth 1 --branch "$BRANCH" "$REPO_URL" "$SRC_DIR"; }
else
  rm -rf "$SRC_DIR"
  git clone --depth 1 --branch "$BRANCH" "$REPO_URL" "$SRC_DIR"
fi

echo "Installing build dependencies..."
(cd "$SRC_DIR" && bun install --frozen-lockfile >/dev/null)

target="$dir/free-pi-cli"
tmp="$dir/.free-pi-cli.$$.tmp"
trap 'rm -f "$tmp"' EXIT

echo "Building standalone binary..."
(cd "$SRC_DIR" && bun build src/index.ts --compile --outfile "$tmp" >/dev/null) \
  || die "build failed"
chmod 755 "$tmp"
mv -f "$tmp" "$target"
trap - EXIT

case ":$PATH:" in
  *":$dir:"*) ;;
  *) echo "Note: add $dir to PATH: export PATH=\"$dir:\$PATH\"" ;;
esac
echo "Installed $target"
