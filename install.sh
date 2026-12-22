#!/usr/bin/env bash
# Installer for the free-pi-cli-minimal fork: git clone + Bun build, no npm at runtime.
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

build_help="$(bun build --help 2>&1 || true)"
autoload_flags=""
case "$build_help" in
  *--no-compile-autoload-bunfig*) autoload_flags="--no-compile-autoload-bunfig --no-compile-autoload-dotenv" ;;
esac
splitting_flag=""
case "$build_help" in
  *--splitting*) splitting_flag="--splitting" ;;
esac
install_help="$(bun install --help 2>&1 || true)"
install_flags="--frozen-lockfile"
case "$install_help" in
  *--backend*) install_flags="$install_flags --backend=copyfile" ;;
esac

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

arch_str=""
case "$(uname -m)" in
  x86_64|amd64) arch_str="x86_64" ;;
  arm64|aarch64) arch_str="aarch64" ;;
  *) arch_str="$(uname -m)" ;;
esac
case "$os" in
  Linux) platform_suffix="unknown-linux-musl" ;;
  Darwin) platform_suffix="apple-darwin" ;;
esac

# Build cache: keyed by source commit, platform/arch, Bun version, build mode and patch version.
# A repeat install of the same commit skips bun install, SDK patches, compilation and asset copy.
# The default build uses Bun --aot (faster startup, lower CPU/RAM); set FREEPI_FAST=1
# (or FREEPI_AOT=0) to force the fast --minify --splitting fallback build.
# Bump CACHE_VERSION when the SDK patches or the cached runtime layout change.
CACHE_VERSION=12
commit="$(git -C "$SRC_DIR" rev-parse --short=12 HEAD)"
build_kind="aot"
if [ "${FREEPI_FAST:-0}" = "1" ] || [ "${FREEPI_AOT:-1}" = "0" ]; then
  build_kind="fast"
fi
if [ "$build_kind" = "aot" ]; then
  case "$build_help" in
    *--aot*) ;;
    *)
      echo "install.sh: this Bun does not support --aot; using the fast build." >&2
      build_kind="fast"
      ;;
  esac
fi
cache_root="${FREEPI_BUILD_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/free-pi-cli-build}"
cache_tag="${os}-${arch_str}-bun$(bun --version)-${build_kind}"
cache_dir="$cache_root/${commit}-${cache_tag}-v${CACHE_VERSION}"
cache_ok() {
  [ -x "$cache_dir/free-pi-cli" ] && [ -f "$cache_dir/photon_rs_bg.wasm" ] && [ -d "$cache_dir/runtime" ] \
    && [ -f "$cache_dir/runtime/theme/dark.json" ] && [ -f "$cache_dir/runtime/package.json" ] \
    && [ -f "$cache_dir/runtime/quickjs.wasm" ] && [ -f "$cache_dir/runtime/codemode-worker.js" ] \
    && [ -f "$cache_dir/runtime/providers-data/deepseek.json" ]
}

target="$dir/free-pi-cli"
tmp="$dir/.free-pi-cli.$$.tmp"
build_dir=""
lock_dir=""
lock_owned=0
cleanup() {
  rm -f "$tmp"
  if [ -n "$build_dir" ]; then rm -rf "$build_dir"; fi
  if [ "$lock_owned" = "1" ] && [ -n "$lock_dir" ]; then rm -rf "$lock_dir"; fi
}
trap cleanup EXIT

release_cache_lock() {
  if [ "$lock_owned" = "1" ] && [ -n "$lock_dir" ]; then rm -rf "$lock_dir"; fi
  lock_owned=0
}

acquire_cache_lock() {
  local tries=0 stale
  mkdir -p "$cache_root"
  lock_dir="$cache_root/.lock-${commit}-${cache_tag}-v${CACHE_VERSION}"
  while ! mkdir "$lock_dir" 2>/dev/null; do
    stale="$(find "$lock_dir" -maxdepth 0 -mmin +2 -print -quit 2>/dev/null || true)"
    if [ -n "$stale" ]; then
      rm -rf "$lock_dir"
      continue
    fi
    tries=$((tries + 1))
    [ "$tries" -lt 300 ] || die "timed out waiting for the build cache lock: $lock_dir"
    sleep 1
  done
  lock_owned=1
}

prune_build_cache() {
  [ -d "$cache_root" ] || return 0
  find "$cache_root" -mindepth 1 -maxdepth 1 -type d -name '.tmp-*' -mtime +1 -exec rm -rf {} + 2>/dev/null || true
  find "$cache_root" -mindepth 1 -maxdepth 1 -type d ! -name '.tmp-*' ! -name '.lock-*' \
    ! -path "$cache_dir" -mtime +30 -exec rm -rf {} + 2>/dev/null || true
}

build_fast_binary() {
  local out="$1"
  if [ -n "$splitting_flag" ]; then
    if (cd "$SRC_DIR" && bun build src/index.ts --compile --minify $splitting_flag $autoload_flags --outfile "$out" >/dev/null); then
      return 0
    fi
  fi
  if (cd "$SRC_DIR" && bun build src/index.ts --compile --minify $autoload_flags --outfile "$out" >/dev/null); then
    return 0
  fi
  (cd "$SRC_DIR" && bun build src/index.ts --compile $autoload_flags --outfile "$out" >/dev/null)
}

if cache_ok; then
  echo "Using cached build ($commit, $build_kind)..."
  touch "$cache_dir" 2>/dev/null || true
else
  acquire_cache_lock
  if cache_ok; then
    echo "Using cached build ($commit, $build_kind)..."
    touch "$cache_dir" 2>/dev/null || true
    release_cache_lock
  else
    echo "Installing build dependencies..."
    # node_modules persists inside the reusable SRC_DIR. Remove it so stale patched SDK files
    # from an older revision cannot bypass the patch script's pristine baseline/state checks.
    rm -rf "$SRC_DIR/node_modules"
    (cd "$SRC_DIR" && bun install $install_flags >/dev/null)

    # All SDK patches live in one idempotent, pristine-baseline-verified script (theme, settings,
    # highlight, Gravity, image-resize worker security fix, perf patches). Run from the cloned
    # source so it matches this commit.
    (cd "$SRC_DIR" && bun scripts/patch-sdk.ts "$SRC_DIR") || die "failed to patch pi SDK"

    build_dir="$cache_root/.tmp-$$"
    rm -rf "$build_dir"
    mkdir -p "$build_dir/runtime/theme" "$build_dir/runtime/assets" "$build_dir/runtime/export-html"
    echo "Building standalone binary ($build_kind)..."
    if [ "$build_kind" = "aot" ]; then
      # --aot compiles to machine code at build time and --minify keeps the final
      # artifact compact; build time is secondary to runtime efficiency. Fall back
      # to the --minify --splitting build only if AOT itself fails.
      if ! (cd "$SRC_DIR" && bun build src/index.ts --compile --aot --minify $autoload_flags --outfile "$build_dir/free-pi-cli" >/dev/null); then
        echo "install.sh: AOT build failed; falling back to the fast build." >&2
        build_fast_binary "$build_dir/free-pi-cli" || die "build failed"
      fi
    else
      build_fast_binary "$build_dir/free-pi-cli" || die "build failed"
    fi

    # Cache pi SDK runtime assets, lazy provider data, quickjs.wasm and the self-contained
    # codemode worker with the binary; photon wasm stays next to the executable.
    (cd "$SRC_DIR" && bun scripts/build-runtime.ts "$build_dir/runtime") || die "failed to prepare runtime assets"
    cp "$SRC_DIR/node_modules/@silvia-odwyer/photon-node/photon_rs_bg.wasm" "$build_dir/photon_rs_bg.wasm"
    chmod 755 "$build_dir/free-pi-cli"
    rm -rf "$cache_dir"
    mkdir -p "$cache_root"
    mv "$build_dir" "$cache_dir"
    build_dir=""
    release_cache_lock
  fi
fi

runtime="${XDG_DATA_HOME:-$HOME/.local/share}/free-pi-cli/runtime"
mkdir -p "$(dirname "$runtime")"
rm -rf "$runtime"
cp -a "$cache_dir/runtime" "$runtime"
cp "$cache_dir/photon_rs_bg.wasm" "$dir/photon_rs_bg.wasm"
cp "$cache_dir/free-pi-cli" "$tmp"
chmod 755 "$tmp"
# Verify the staged binary starts before replacing an existing installation.
"$tmp" --version >/dev/null 2>&1 || die "installed binary failed its startup check"
mv -f "$tmp" "$target"
trap - EXIT
prune_build_cache

# Preinstall fd and rg into the agent's tool dir. The pi SDK checks this dir first,
# so the first grep/find needs no GitHub download and later calls skip a PATH probe.
tools_bin="$HOME/.free-pi/agent/bin"
mkdir -p "$tools_bin"

# Pinned release assets and their SHA-256 digests (Linux musl / macOS, x86_64 / arm64).
# Update both the tag and every digest together when bumping a tool version.
rust_tool_sha() {
  case "$1:${arch_str}-${platform_suffix}" in
    rg:x86_64-unknown-linux-musl) printf '%s' '54268ab4643c00a290a29b0086066d64b3f56236dd805ec64629a86f9bd29fd0' ;;
    rg:aarch64-unknown-linux-musl) printf '%s' '374f1886be881e8e8683d7107278f7af1b6017fda75eb97de71f5783f42b0110' ;;
    rg:x86_64-apple-darwin) printf '%s' 'aa9183b0e0bfac03c5818895ad18b75001c402d230063898abfe5a58cd413caa' ;;
    rg:aarch64-apple-darwin) printf '%s' '5a145656d5067144001bfce6648767fd3254599aa736f1ffdb7fb907760b8ca1' ;;
    fd:x86_64-unknown-linux-musl) printf '%s' '7e2d07fa2b8807642aaec67b7e2972a9fbe4db26fcb340a7372392db42b26694' ;;
    fd:aarch64-unknown-linux-musl) printf '%s' '63ea52cb31586e6d98efa2f06d73d542f16c7d0c4af0f07b579aaf9714cf907a' ;;
    fd:x86_64-apple-darwin) printf '%s' '0f02e6000a8c896cd254cf4dccc7da1e604e77a32c6783609eed5e4cb07785e3' ;;
    fd:aarch64-apple-darwin) printf '%s' '81bf98a16d3d7230e4a9123fcede243d71ea31a577113476ed43f1cdf4773162' ;;
  esac
}

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    bun -e 'const c = require("node:crypto"), fs = require("node:fs"); process.stdout.write(c.createHash("sha256").update(fs.readFileSync(process.argv[1])).digest("hex"));' "$1"
  fi
}

install_rust_tool() {
  local tool="$1" repo="$2" candidates="$3" tag="$4" expected_sha="$5"
  local asset="${repo##*/}"
  local dest="$tools_bin/$tool"
  if [ -x "$dest" ]; then return 0; fi
  local candidate system
  for candidate in $candidates; do
    if system="$(command -v "$candidate" 2>/dev/null)"; then
      [ -n "$system" ] || continue
      if ln -sf "$system" "$dest"; then
        echo "Linked $tool -> $system"
        return 0
      fi
    fi
  done
  if [ -z "$arch_str" ] || [ -z "$platform_suffix" ] || [ -z "$expected_sha" ]; then
    return 1
  fi
  local url tmpdir found dest_tmp actual_sha
  dest_tmp="$dest.$$.tmp"
  url="https://github.com/$repo/releases/download/$tag/${asset}-${tag}-${arch_str}-${platform_suffix}.tar.gz"
  tmpdir="$(mktemp -d)"
  if ! curl -fsSL -o "$tmpdir/archive.tar.gz" "$url" 2>/dev/null; then
    rm -rf "$tmpdir"
    return 1
  fi
  actual_sha="$(sha256_file "$tmpdir/archive.tar.gz" || true)"
  if [ "$actual_sha" != "$expected_sha" ]; then
    echo "install.sh: checksum mismatch for $tool; skipping preinstall." >&2
    rm -rf "$tmpdir"
    return 1
  fi
  if ! tar -xzf "$tmpdir/archive.tar.gz" -C "$tmpdir" 2>/dev/null; then
    rm -rf "$tmpdir"
    return 1
  fi
  found="$(find "$tmpdir" -type f -name "$tool" -print -quit 2>/dev/null || true)"
  if [ -z "$found" ] || ! cp "$found" "$dest_tmp" 2>/dev/null; then
    rm -rf "$tmpdir"
    rm -f "$dest_tmp"
    return 1
  fi
  if ! chmod 755 "$dest_tmp" || ! mv -f "$dest_tmp" "$dest"; then
    rm -rf "$tmpdir"
    rm -f "$dest_tmp"
    return 1
  fi
  rm -rf "$tmpdir"
  echo "Installed $tool -> $dest"
}

install_rust_tool rg BurntSushi/ripgrep "rg" "16.0.0" "$(rust_tool_sha rg)" \
  || echo "Note: could not preinstall rg; free-pi-cli will download it on first use."
install_rust_tool fd sharkdp/fd "fd fdfind" "v10.5.2" "$(rust_tool_sha fd)" \
  || echo "Note: could not preinstall fd; free-pi-cli will download it on first use."

# RTK (Rust Token Killer) compresses bash tool output. Pin the Apache-2.0
# rtk-oss v1.4.0 binary and verify its SHA-256. A system rtk that passes
# `rtk gain --help` (not the unrelated Rust Type Kit) is linked instead.
rtk_sha() {
  case "${arch_str}-${platform_suffix}" in
    aarch64-apple-darwin) printf '%s' 'a8914701b8b7406924b48f2427e819c79fc6e0a56c7f4ef871301cf4fe1b56cc' ;;
    x86_64-apple-darwin) printf '%s' '30c5fb9f9a72008fc0b66788035157cce4d8ff27e8d48bc52ce135fdcc5a615e' ;;
    aarch64-unknown-linux-musl) printf '%s' '0e36be83aaffe3e7d035547b5c7bd496c27c9b1d0956353ed47fcae39f9f3f08' ;;
    x86_64-unknown-linux-musl) printf '%s' '73a40ba6c7a1c4d2dc92f59976dfb043203e52d714d20efc906297a254a7a838' ;;
  esac
}

install_rtk_tool() {
  local dest="$tools_bin/rtk" url tmpdir found dest_tmp actual_sha expected_sha system
  if [ -x "$dest" ]; then return 0; fi
  if system="$(command -v rtk 2>/dev/null)" && "$system" gain --help >/dev/null 2>&1; then
    if ln -sf "$system" "$dest"; then
      echo "Linked rtk -> $system"
      return 0
    fi
  fi
  expected_sha="$(rtk_sha)"
  if [ -z "$arch_str" ] || [ -z "$platform_suffix" ] || [ -z "$expected_sha" ]; then
    return 1
  fi
  dest_tmp="$dest.$$.tmp"
  url="https://github.com/rtk-ai/rtk/releases/download/v1.4.0/rtk-oss-${arch_str}-${platform_suffix}.tar.gz"
  tmpdir="$(mktemp -d)"
  if ! curl -fsSL -o "$tmpdir/rtk.tar.gz" "$url" 2>/dev/null; then
    rm -rf "$tmpdir"
    return 1
  fi
  actual_sha="$(sha256_file "$tmpdir/rtk.tar.gz" || true)"
  if [ "$actual_sha" != "$expected_sha" ]; then
    echo "install.sh: checksum mismatch for rtk; skipping RTK." >&2
    rm -rf "$tmpdir"
    return 1
  fi
  if ! tar -xzf "$tmpdir/rtk.tar.gz" -C "$tmpdir" 2>/dev/null; then
    rm -rf "$tmpdir"
    return 1
  fi
  found="$(find "$tmpdir" -type f -name rtk -print -quit 2>/dev/null || true)"
  if [ -z "$found" ] || ! cp "$found" "$dest_tmp" 2>/dev/null; then
    rm -rf "$tmpdir"
    rm -f "$dest_tmp"
    return 1
  fi
  if ! chmod 755 "$dest_tmp" || ! mv -f "$dest_tmp" "$dest"; then
    rm -rf "$tmpdir"
    rm -f "$dest_tmp"
    return 1
  fi
  rm -rf "$tmpdir"
  echo "Installed rtk -> $dest"
}

install_rtk_tool || echo "Note: could not preinstall rtk; bash commands will run without RTK compression."

case ":$PATH:" in
  *":$dir:"*) ;;
  *) echo "Note: add $dir to PATH: export PATH=\"$dir:\$PATH\"" ;;
esac
echo "Installed $target"
