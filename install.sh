#!/usr/bin/env bash
# free-pi-cli installer (Zig). Usage:
#   curl -fsSL https://raw.githubusercontent.com/randomuser21-lab/free-pi-cli-minimal/main/install.sh | bash
set -euo pipefail

main() {
REPO_URL="${FREEPI_REPO_URL:-https://github.com/randomuser21-lab/free-pi-cli-minimal.git}"
BRANCH="${FREEPI_BRANCH:-main}"
SRC_DIR="${FREEPI_SRC_DIR:-$HOME/.cache/free-pi-cli-src}"
ZIG_VERSION="${FREEPI_ZIG_VERSION:-0.16.0}"
ZIG_CACHE="${FREEPI_ZIG_DIR:-$HOME/.cache/free-pi-cli-zig}"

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
command -v tar >/dev/null 2>&1 || die "tar is required"

# Install folder: explicit dir, then the folder of an existing free-pi-cli on PATH,
# then /usr/local/bin if writable, else ~/.local/bin.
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

# Zig 0.16: use an installer copy if present, else a system zig 0.16, else download.
zig_bin=""
if command -v zig >/dev/null 2>&1 && zig version 2>/dev/null | grep -q '^0\.16\.'; then
  zig_bin="$(command -v zig)"
elif [ -x "$ZIG_CACHE/zig" ] && "$ZIG_CACHE/zig" version 2>/dev/null | grep -q '^0\.16\.'; then
  zig_bin="$ZIG_CACHE/zig"
else
  case "$(uname -m)" in
    x86_64|amd64) arch="x86_64" ;;
    arm64|aarch64) arch="aarch64" ;;
    *) die "unsupported architecture: $(uname -m)" ;;
  esac
  case "$os" in
    Linux) os_slug="linux" ;;
    Darwin) os_slug="macos" ;;
  esac
  echo "Installing Zig $ZIG_VERSION..."
  mkdir -p "$ZIG_CACHE"
  tmp_zig="$(mktemp -d "${TMPDIR:-/tmp}/zig.XXXXXX")"
  url="https://ziglang.org/download/${ZIG_VERSION}/zig-${arch}-${os_slug}-${ZIG_VERSION}.tar.xz"
  curl -fsSL "$url" -o "$tmp_zig/zig.tar.xz" || die "could not download Zig from $url"
  tar -xJf "$tmp_zig/zig.tar.xz" -C "$tmp_zig" || die "could not extract Zig archive"
  rm -rf "$ZIG_CACHE"
  mkdir -p "$ZIG_CACHE"
  cp -R "$tmp_zig"/zig-*/. "$ZIG_CACHE"/
  rm -rf "$tmp_zig"
  chmod +x "$ZIG_CACHE/zig"
  zig_bin="$ZIG_CACHE/zig"
fi
[ -x "$zig_bin" ] || die "zig not available"

echo "Fetching source ($REPO_URL)..."
SRC_MARKER="$SRC_DIR/.free-pi-cli-src"
if [ -e "$SRC_DIR" ] || [ -L "$SRC_DIR" ]; then
  [ -d "$SRC_DIR/.git" ] || die "refusing to use $SRC_DIR: it exists but is not a free-pi-cli git checkout (set FREEPI_SRC_DIR to another folder)"
  if ! status_out="$(git -C "$SRC_DIR" status --porcelain -- . ':(exclude).free-pi-cli-src' 2>/dev/null)"; then
    die "refusing to reset $SRC_DIR: git status failed"
  fi
  if [ -n "$status_out" ]; then
    die "refusing to reset $SRC_DIR: it has uncommitted changes"
  fi
  git -C "$SRC_DIR" remote set-url origin "$REPO_URL"
  git -C "$SRC_DIR" fetch --depth 1 origin "$BRANCH" >/dev/null 2>&1 \
    || die "could not fetch $BRANCH from $REPO_URL in $SRC_DIR"
  git -C "$SRC_DIR" reset --hard --quiet FETCH_HEAD || die "could not reset $SRC_DIR to FETCH_HEAD"
  printf '%s\n' "$REPO_URL" > "$SRC_MARKER"
else
  git clone --depth 1 --branch "$BRANCH" "$REPO_URL" "$SRC_DIR" || die "git clone failed for $REPO_URL"
  printf '%s\n' "$REPO_URL" > "$SRC_MARKER"
fi

echo "Building free-pi-cli (ReleaseFast)..."
(cd "$SRC_DIR" && "$zig_bin" build -Doptimize=ReleaseFast) || die "zig build failed"
bin="$SRC_DIR/zig-out/bin/free-pi-cli"
[ -f "$bin" ] || die "build finished but $bin is missing"
install -m 755 "$bin" "$dir/free-pi-cli"
# Optional alias kept for users of the previous prototype name.
ln -sf "$dir/free-pi-cli" "$dir/piz" 2>/dev/null || true
echo "Installed $dir/free-pi-cli"
"$dir/free-pi-cli" --version || true
}
main "$@"
