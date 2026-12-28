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
  # Official SHA-256 of ziglang.org release tarballs (see https://ziglang.org/download/index.json).
  case "${arch}-${os_slug}" in
    x86_64-linux)  zig_sha256="70e49664a74374b48b51e6f3fdfbf437f6395d42509050588bd49abe52ba3d00" ;;
    aarch64-linux) zig_sha256="ea4b09bfb22ec6f6c6ceac57ab63efb6b46e17ab08d21f69f3a48b38e1534f17" ;;
    x86_64-macos)  zig_sha256="0387557ed1877bc6a2e1802c8391953baddba76081876301c522f52977b52ba7" ;;
    aarch64-macos) zig_sha256="b23d70deaa879b5c2d486ed3316f7eaa53e84acf6fc9cc747de152450d401489" ;;
    *) die "no pinned SHA-256 for ${arch}-${os_slug} (set FREEPI_ZIG_DIR to an existing Zig $ZIG_VERSION install)" ;;
  esac
  if [ "$ZIG_VERSION" != "0.16.0" ]; then
    die "no pinned SHA-256 for Zig $ZIG_VERSION (only 0.16.0 is pinned)"
  fi
  if [ -z "$ZIG_CACHE" ] || [ "$ZIG_CACHE" = "/" ] || [ "$ZIG_CACHE" = "$HOME" ]; then
    die "refusing to use $ZIG_CACHE as FREEPI_ZIG_DIR"
  fi
  if [ -e "$ZIG_CACHE" ] && [ ! -f "$ZIG_CACHE/.free-pi-cli-zig" ] && [ ! -x "$ZIG_CACHE/zig" ]; then
    die "refusing to remove $ZIG_CACHE: not a free-pi-cli Zig install (set FREEPI_ZIG_DIR to another folder)"
  fi
  tmp_zig="$(mktemp -d "${TMPDIR:-/tmp}/zig.XXXXXX")"
  url="https://ziglang.org/download/${ZIG_VERSION}/zig-${arch}-${os_slug}-${ZIG_VERSION}.tar.xz"
  curl -fsSL "$url" -o "$tmp_zig/zig.tar.xz" || die "could not download Zig from $url"
  if command -v sha256sum >/dev/null 2>&1; then
    actual_sha256="$(sha256sum "$tmp_zig/zig.tar.xz" | awk '{print $1}')"
  elif command -v shasum >/dev/null 2>&1; then
    actual_sha256="$(shasum -a 256 "$tmp_zig/zig.tar.xz" | awk '{print $1}')"
  else
    rm -rf "$tmp_zig"
    die "sha256sum or shasum is required to verify the Zig download"
  fi
  if [ "$actual_sha256" != "$zig_sha256" ]; then
    rm -rf "$tmp_zig"
    die "Zig archive SHA-256 mismatch (expected $zig_sha256, got $actual_sha256)"
  fi
  tar -xJf "$tmp_zig/zig.tar.xz" -C "$tmp_zig" || die "could not extract Zig archive"
  rm -rf "$ZIG_CACHE"
  mkdir -p "$ZIG_CACHE"
  cp -R "$tmp_zig"/zig-*/. "$ZIG_CACHE"/
  rm -rf "$tmp_zig"
  chmod +x "$ZIG_CACHE/zig"
  printf '%s\n' "$ZIG_VERSION" > "$ZIG_CACHE/.free-pi-cli-zig"
  zig_bin="$ZIG_CACHE/zig"
fi
[ -x "$zig_bin" ] || die "zig not available"

echo "Fetching source ($REPO_URL)..."
SRC_MARKER="$SRC_DIR/.free-pi-cli-src"
if [ -e "$SRC_DIR" ] || [ -L "$SRC_DIR" ]; then
  [ -d "$SRC_DIR/.git" ] || die "refusing to use $SRC_DIR: it exists but is not a free-pi-cli git checkout (set FREEPI_SRC_DIR to another folder)"
  # Only tracked modifications block the reset: `git reset --hard` leaves
  # untracked files (node_modules, build output) alone, so they must not
  # prevent an update.
  if ! status_out="$(git -C "$SRC_DIR" status --porcelain --untracked-files=no -- . ':(exclude).free-pi-cli-src' 2>/dev/null)"; then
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
