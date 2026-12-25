#!/usr/bin/env bash
# Installer for the free-pi-cli-minimal fork: git clone + Bun build, no npm at runtime.
# Usage: curl -fsSL https://raw.githubusercontent.com/randomuser21-lab/free-pi-cli-minimal/main/install.sh | bash
set -euo pipefail

main() {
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
BUN_VERSION="${FREEPI_BUN_VERSION:-1.5.0}"
if ! command -v bun >/dev/null 2>&1; then
  if [ ! -x "$HOME/.bun/bin/bun" ]; then
    echo "Installing Bun v$BUN_VERSION..."
    curl --proto '=https' --proto-redir '=https' --tlsv1.2 -fsSL https://bun.sh/install | bash -s "bun-v$BUN_VERSION" || die "could not install Bun v$BUN_VERSION"
  fi
  export PATH="$HOME/.bun/bin:$PATH"
fi
command -v bun >/dev/null 2>&1 || die "bun is not on PATH after install"
bun_version="$(bun --version 2>/dev/null || true)"
if [ -n "$bun_version" ] && ! BUNVER="$bun_version" bun -e 'const v = process.env.BUNVER.split(".").map(Number); const ok = v[0] > 1 || (v[0] === 1 && (v[1] > 3 || (v[1] === 3 && v[2] >= 14))); process.exit(ok ? 0 : 1);' 2>/dev/null; then
  die "bun $bun_version is too old (need >= 1.3.14; set FREEPI_BUN_VERSION to install a newer release)"
fi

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
SRC_MARKER="$SRC_DIR/.free-pi-cli-src"
if [ -e "$SRC_DIR" ] || [ -L "$SRC_DIR" ]; then
  # Only ever update a source folder this installer created. An arbitrary existing folder is never removed or reset.
  [ -d "$SRC_DIR/.git" ] || die "refusing to use $SRC_DIR: it exists but is not a free-pi-cli git checkout (set FREEPI_SRC_DIR to another folder)"
  if ! status_out="$(git -C "$SRC_DIR" status --porcelain -- . ':(exclude).free-pi-cli-src' 2>/dev/null)"; then
    die "refusing to reset $SRC_DIR: git status failed (is it a healthy checkout?)"
  fi
  if [ -n "$status_out" ]; then
    die "refusing to reset $SRC_DIR: it has uncommitted changes (use the default SRC_DIR or commit/stash them)"
  fi
  origin_url="$(git -C "$SRC_DIR" remote get-url origin 2>/dev/null || true)"
  if [ ! -f "$SRC_MARKER" ] && [ "$origin_url" != "$REPO_URL" ]; then
    die "refusing to reset $SRC_DIR: it was not installed by this script (no $SRC_MARKER) and its origin is $origin_url, not $REPO_URL"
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
CACHE_VERSION=22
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
    && [ -f "$cache_dir/runtime/providers-data/deepseek.json" ] \
    && { [ -f "$cache_dir/runtime/libfff_c.so" ] || [ -f "$cache_dir/runtime/libfff_c.dylib" ]; }
}

target="$dir/free-pi-cli"
tmp="$dir/.free-pi-cli.$$.tmp"
build_dir=""
runtime_tmp=""
runtime_old=""
photon_tmp=""
photon_old=""
lock_dir=""
lock_owned=0
lock_token=""
lock_heartbeat_pid=""
install_committed=0
source_tmp=""
stop_lock_heartbeat() {
  if [ -n "$lock_heartbeat_pid" ]; then
    kill "$lock_heartbeat_pid" 2>/dev/null || true
    wait "$lock_heartbeat_pid" 2>/dev/null || true
    lock_heartbeat_pid=""
  fi
}
cleanup() {
  stop_lock_heartbeat
  rm -f "$tmp" "$photon_tmp"
  if [ -n "$build_dir" ]; then rm -rf "$build_dir"; fi
  if [ -n "$source_tmp" ]; then rm -rf "$source_tmp"; fi
  if [ -n "$runtime_tmp" ]; then rm -rf "$runtime_tmp"; fi
  if [ -n "$photon_old" ]; then
    if [ "$install_committed" != "1" ]; then
      mv -f "$photon_old" "$dir/photon_rs_bg.wasm" 2>/dev/null || true
    else
      rm -f "$photon_old"
    fi
  fi
  if [ -n "$runtime_old" ]; then
    if [ "$install_committed" != "1" ] && [ -n "${runtime:-}" ]; then
      rm -rf "$runtime"
      mv "$runtime_old" "$runtime" 2>/dev/null || true
    else
      rm -rf "$runtime_old"
    fi
  fi
  if [ "$lock_owned" = "1" ] && [ -n "$lock_dir" ] \
    && [ "$(cat "$lock_dir/owner" 2>/dev/null || true)" = "$lock_token" ]; then
    rm -rf "$lock_dir"
  fi
}
trap cleanup EXIT

release_cache_lock() {
  stop_lock_heartbeat
  if [ "$lock_owned" = "1" ] && [ -n "$lock_dir" ] \
    && [ "$(cat "$lock_dir/owner" 2>/dev/null || true)" = "$lock_token" ]; then
    rm -rf "$lock_dir"
  fi
  lock_owned=0
  lock_token=""
}

acquire_cache_lock() {
  local tries=0 stale owner
  mkdir -p "$cache_root" 2>/dev/null || die "cannot create build cache directory: $cache_root"
  [ -w "$cache_root" ] || die "build cache directory is not writable: $cache_root"
  lock_dir="$cache_root/.lock-${commit}-${cache_tag}-v${CACHE_VERSION}"
  while ! mkdir "$lock_dir" 2>/dev/null; do
    if [ ! -d "$lock_dir" ]; then
      die "cannot create build cache lock in $cache_root"
    fi
    owner="$(cat "$lock_dir/pid" 2>/dev/null || true)"
    if [ -n "$owner" ] && ! kill -0 "$owner" 2>/dev/null; then
      rm -rf "$lock_dir"
      continue
    fi
    stale="$(find "$lock_dir" -maxdepth 0 -mmin +2 -print -quit 2>/dev/null || true)"
    if [ -n "$stale" ]; then
      rm -rf "$lock_dir"
      continue
    fi
    tries=$((tries + 1))
    [ "$tries" -lt 600 ] || die "timed out waiting for the build cache lock: $lock_dir"
    sleep 1
  done
  lock_owned=1
  lock_token="$$-$(date +%s)-${RANDOM:-0}"
  if ! printf '%s' "$lock_token" > "$lock_dir/owner" 2>/dev/null; then
    rm -rf "$lock_dir"
    lock_owned=0
    die "cannot write build cache lock owner in $cache_root"
  fi
  printf '%s\n' "$$" > "$lock_dir/pid" 2>/dev/null || true
  (
    while kill -0 $$ 2>/dev/null && [ -d "$lock_dir" ] && [ "$(cat "$lock_dir/owner" 2>/dev/null || true)" = "$lock_token" ]; do
      touch "$lock_dir" 2>/dev/null || exit 0
      sleep 15
    done
  ) >/dev/null 2>&1 &
  lock_heartbeat_pid=$!
}

prune_build_cache() {
  [ -d "$cache_root" ] || return 0
  find "$cache_root" -mindepth 1 -maxdepth 1 -type d -name '.tmp-*' -mtime +1 -exec rm -rf {} + 2>/dev/null || true
  find "$cache_root" -mindepth 1 -maxdepth 1 -type d ! -name '.tmp-*' ! -name '.lock-*' \
    ! -name 'source-tools-*' ! -path "$cache_dir" -mtime +30 -exec rm -rf {} + 2>/dev/null || true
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

# Compile every native/Rust helper from pinned source on this machine with a
# release++ profile (fat LTO, one codegen unit, target-cpu=native, stripped).
# Prebuilt downloads and system binaries are only fallbacks if the build cannot run.
SOURCE_TOOL_BUILD_REV=1
source_tools_cache=""
source_tools_ready=0
rust_host=""
rustc_version=""
fff_source_lib=""
rg_source_path=""
fd_source_path=""
rtk_source_path=""

version_at_least_1_96() {
  local version="$1" major minor rest
  [ -n "$version" ] || return 1
  major="${version%%.*}"
  rest="${version#*.}"
  minor="${rest%%.*}"
  case "$major" in ''|*[!0-9]*) return 1 ;; esac
  case "$minor" in ''|*[!0-9]*) return 1 ;; esac
  [ "$major" -gt 1 ] || { [ "$major" -eq 1 ] && [ "$minor" -ge 96 ]; }
}

install_rustup() {
  local tmp_init
  tmp_init="$(mktemp -d)"
  if curl --proto '=https' --proto-redir '=https' --tlsv1.2 -fsSL https://sh.rustup.rs -o "$tmp_init/rustup-init.sh" 2>/dev/null; then
    sh "$tmp_init/rustup-init.sh" -y --profile minimal --default-toolchain stable >/dev/null 2>&1 || true
  fi
  rm -rf "$tmp_init"
  export PATH="$HOME/.cargo/bin:$PATH"
}

ensure_rust_toolchain() {
  export PATH="$HOME/.cargo/bin:$PATH"
  if command -v cargo >/dev/null 2>&1 && command -v rustc >/dev/null 2>&1 \
    && version_at_least_1_96 "$(rustc --version 2>/dev/null | awk '{print $2}')"; then
    # Stop repository rust-toolchain.toml files from forcing extra components.
    if command -v rustup >/dev/null 2>&1; then
      local active
      active="$(rustup show active-toolchain 2>/dev/null | awk '{print $1}' || true)"
      if [ -n "$active" ]; then export RUSTUP_TOOLCHAIN="${RUSTUP_TOOLCHAIN:-$active}"; fi
    fi
    return 0
  fi
  if command -v rustup >/dev/null 2>&1; then
    echo "Installing Rust stable toolchain (minimal)..."
    rustup toolchain install stable --profile minimal --no-self-update >/dev/null 2>&1 || true
    if ! version_at_least_1_96 "$(RUSTUP_TOOLCHAIN=stable rustc --version 2>/dev/null | awk '{print $2}')"; then
      rustup update stable --no-self-update >/dev/null 2>&1 || true
    fi
    export RUSTUP_TOOLCHAIN=stable
  else
    echo "Installing Rust toolchain via rustup (stable, minimal)..."
    install_rustup
    export RUSTUP_TOOLCHAIN=stable
  fi
  command -v cargo >/dev/null 2>&1 && command -v rustc >/dev/null 2>&1 \
    && version_at_least_1_96 "$(RUSTUP_TOOLCHAIN="${RUSTUP_TOOLCHAIN:-stable}" rustc --version 2>/dev/null | awk '{print $2}')"
}

configure_cargo_optimized() {
  export CARGO_PROFILE_RELEASE_OPT_LEVEL=3
  export CARGO_PROFILE_RELEASE_LTO=fat
  export CARGO_PROFILE_RELEASE_CODEGEN_UNITS=1
  export CARGO_PROFILE_RELEASE_STRIP=symbols
  export RUSTFLAGS="${RUSTFLAGS:+$RUSTFLAGS }-C target-cpu=native"
}

source_tool_cache_path() {
  local name="$1" tag="$2" artifact="$3"
  printf '%s/%s/%s-%s-rust%s-native-v%s/%s' \
    "$source_tools_cache" "$name" "$tag" "$rust_host" "$rustc_version" "$SOURCE_TOOL_BUILD_REV" "$artifact"
}

build_source_artifact() {
  local name="$1" repo="$2" tag="$3" commit_sha="$4" artifact="$5" kind="$6"
  shift 6
  local path src target log built actual_commit
  path="$(source_tool_cache_path "$name" "$tag" "$artifact")"
  if { [ "$kind" = "bin" ] && [ -x "$path" ]; } || { [ "$kind" = "lib" ] && [ -f "$path" ]; }; then
    printf '%s' "$path"
    return 0
  fi
  [ "$source_tools_ready" = "1" ] || return 1
  src="$source_tmp/src-$name"
  target="$source_tmp/target-$name"
  log="$source_tmp/$name-build.log"
  rm -rf "$src" "$target"
  mkdir -p "$source_tmp" "$(dirname "$path")"
  echo "Building $name $tag from source (release++: fat LTO, target-cpu=native)..." >&2
  if ! git clone --quiet --depth 1 --branch "$tag" "$repo" "$src" >/dev/null 2>&1; then
    echo "install.sh: could not clone $repo at $tag." >&2
    return 1
  fi
  actual_commit="$(git -C "$src" rev-parse HEAD 2>/dev/null || true)"
  if [ "$actual_commit" != "$commit_sha" ]; then
    echo "install.sh: unexpected $name commit $actual_commit (expected $commit_sha)." >&2
    rm -rf "$src"
    return 1
  fi
  if ! (cd "$src" && CARGO_TARGET_DIR="$target" cargo build --release --locked "$@" >"$log" 2>&1); then
    echo "install.sh: $name source build failed:" >&2
    tail -20 "$log" >&2 || true
    rm -rf "$src" "$target"
    return 1
  fi
  built="$target/release/$artifact"
  if [ ! -f "$built" ]; then
    echo "install.sh: $name build did not produce $artifact." >&2
    rm -rf "$src" "$target"
    return 1
  fi
  if ! cp "$built" "$path.tmp" || ! chmod 755 "$path.tmp" || ! mv -f "$path.tmp" "$path"; then
    rm -f "$path.tmp"
    rm -rf "$src" "$target"
    return 1
  fi
  rm -rf "$src" "$target"
  printf '%s' "$path"
}

prepare_source_tools() {
  local fff_lib_name
  case "$os" in
    Darwin) fff_lib_name="libfff_c.dylib" ;;
    *) fff_lib_name="libfff_c.so" ;;
  esac
  if [ "${FREEPI_SOURCE_TOOLS:-1}" = "0" ]; then
    echo "Skipping local tool compilation (FREEPI_SOURCE_TOOLS=0)."
    return 0
  fi
  if ! ensure_rust_toolchain; then
    echo "install.sh: Rust 1.96+ toolchain unavailable; using prebuilt tool binaries." >&2
    return 0
  fi
  configure_cargo_optimized
  rust_host="$(rustc -vV 2>/dev/null | sed -n 's/^host: //p' || true)"
  rustc_version="$(rustc --version 2>/dev/null | awk '{print $2}' || true)"
  source_tools_cache="$cache_root/source-tools-v${SOURCE_TOOL_BUILD_REV}"
  source_tmp="$cache_root/.tmp-source-tools-$$"
  mkdir -p "$source_tmp"
  source_tools_ready=1
  if fff_source_lib="$(build_source_artifact fff https://github.com/dmtrKovalenko/fff.git v0.12.1 a0ad633f6a2657752dab89b4819249a3115faaf6 "$fff_lib_name" lib -p fff-c --lib)"; then
    :
  else
    fff_source_lib=""
    echo "install.sh: could not build fff from source; keeping the packaged native library." >&2
  fi
  if rg_source_path="$(build_source_artifact rg https://github.com/BurntSushi/ripgrep.git 16.0.0 669cb4c755db20b26c3af3d923c042ae224c7496 rg bin)"; then
    :
  else
    rg_source_path=""
    echo "install.sh: could not build rg from source; using fallback." >&2
  fi
  if fd_source_path="$(build_source_artifact fd https://github.com/sharkdp/fd.git v10.5.2 b2a287b3993768e0ec52f0852916917f23fb2a38 fd bin)"; then
    :
  else
    fd_source_path=""
    echo "install.sh: could not build fd from source; using fallback." >&2
  fi
  if rtk_source_path="$(build_source_artifact rtk https://github.com/rtk-ai/rtk.git v1.4.0 53db0fe8254ac6589b4c7f8ff8e4d00b880a3a56 rtk bin -p rtk --no-default-features)"; then
    :
  else
    rtk_source_path=""
    echo "install.sh: could not build rtk from source; using fallback." >&2
  fi
  rm -rf "$source_tmp"
  source_tmp=""
}

prepare_source_tools

acquire_cache_lock
if cache_ok; then
  echo "Using cached build ($commit, $build_kind)..."
  touch "$cache_dir" 2>/dev/null || true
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
    # --aot-allow-code-from-disk lets runtime-optional dynamic imports (user
    # extensions via jiti, the codemode worker, fff's native binding) load from
    # disk instead of throwing, which is what the TS1000xx diagnostics warn about.
    aot_flags="$autoload_flags"
    case "$build_help" in
      *--aot-allow-code-from-disk*) aot_flags="$aot_flags --aot-allow-code-from-disk" ;;
    esac
    aot_log="$build_dir/aot-build.log"
    if ! (cd "$SRC_DIR" && bun build src/index.ts --compile --aot --minify $aot_flags --outfile "$build_dir/free-pi-cli" >/dev/null 2>"$aot_log"); then
      cat "$aot_log" >&2
      echo "install.sh: AOT build failed; falling back to the fast build." >&2
      build_fast_binary "$build_dir/free-pi-cli" || die "build failed"
    else
      # Third-party packages emit TS10xxxx diagnostics for dynamic imports and
      # optional per-platform native bindings; none affect this build. Summarize
      # them and still print any other warning verbatim.
      aot_warns="$(grep '^warn:' "$aot_log" 2>/dev/null || true)"
      aot_other="$(printf '%s\n' "$aot_warns" | grep -vE '^warn: TS10[0-9]+:' || true)"
      aot_count="$(printf '%s\n' "$aot_warns" | grep -cE '^warn: TS10[0-9]+:' || true)"
      if [ -n "$aot_other" ]; then printf '%s\n' "$aot_other" >&2; fi
      if [ "$aot_count" -gt 0 ]; then
        echo "install.sh: ignored $aot_count benign bun AOT warning(s) from third-party packages"
      fi
      rm -f "$aot_log"
    fi
  else
    build_fast_binary "$build_dir/free-pi-cli" || die "build failed"
  fi

  # Cache pi SDK runtime assets, lazy provider data, quickjs.wasm and the self-contained
  # codemode worker with the binary; photon wasm stays next to the executable.
  (cd "$SRC_DIR" && bun scripts/build-runtime.ts "$build_dir/runtime") || die "failed to prepare runtime assets"
  if [ -n "$fff_source_lib" ]; then
    cp "$fff_source_lib" "$build_dir/runtime/$(basename "$fff_source_lib")"
  fi
  [ -f "$SRC_DIR/node_modules/@silvia-odwyer/photon-node/photon_rs_bg.wasm" ] \
    || die "photon wasm missing from node_modules (image tools would fail)"
  cp "$SRC_DIR/node_modules/@silvia-odwyer/photon-node/photon_rs_bg.wasm" "$build_dir/photon_rs_bg.wasm"
  chmod 755 "$build_dir/free-pi-cli"
  cache_old="${cache_dir}.old.$$"
  rm -rf "$cache_old"
  if [ -e "$cache_dir" ]; then mv "$cache_dir" "$cache_old"; fi
  if ! mv "$build_dir" "$cache_dir"; then
    if [ -e "$cache_old" ]; then mv "$cache_old" "$cache_dir"; fi
    die "failed to publish build cache"
  fi
  rm -rf "$cache_old"
  build_dir=""
fi

runtime="${XDG_DATA_HOME:-$HOME/.local/share}/free-pi-cli/runtime"
mkdir -p "$(dirname "$runtime")"
# Stage everything first; only swap the runtime, wasm and binary after the binary passes its startup check.
runtime_tmp="${runtime}.new.$$"
photon_tmp="$dir/.photon_rs_bg.wasm.$$.tmp"
rm -rf "$runtime_tmp"
cp -a "$cache_dir/runtime" "$runtime_tmp"
if [ -n "$fff_source_lib" ]; then
  cp "$fff_source_lib" "$runtime_tmp/$(basename "$fff_source_lib")"
fi
cp "$cache_dir/photon_rs_bg.wasm" "$photon_tmp"
cp "$cache_dir/free-pi-cli" "$tmp"
chmod 755 "$tmp"
runtime_old="${runtime}.old.$$"
rm -rf "$runtime_old"
if [ -e "$runtime" ]; then mv "$runtime" "$runtime_old"; fi
if ! mv "$runtime_tmp" "$runtime"; then
  die "failed to publish runtime assets"
fi
runtime_tmp=""
# Verify the staged binary against the staged runtime before replacing the installation.
PI_PACKAGE_DIR="$runtime" "$tmp" --version >/dev/null 2>&1 || die "installed binary failed its startup check"
if [ -e "$dir/photon_rs_bg.wasm" ]; then
  photon_backup="$dir/.photon_rs_bg.wasm.old.$$"
  cp -p "$dir/photon_rs_bg.wasm" "$photon_backup" || die "could not back up photon wasm"
  photon_old="$photon_backup"
fi
if ! mv -f "$photon_tmp" "$dir/photon_rs_bg.wasm"; then
  die "failed to publish photon wasm"
fi
photon_tmp=""
if ! mv -f "$tmp" "$target"; then
  die "failed to replace $target"
fi
install_committed=1
rm -rf "$runtime_old"
runtime_old=""
release_cache_lock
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

resolve_path() {
  bun -e 'const fs = require("node:fs"); try { process.stdout.write(fs.realpathSync(process.argv[1])); } catch { process.stdout.write(process.argv[1]); }' "$1"
}

link_system_tool() {
  local tool="$1" dest="$2" marker="$3" system="$4"
  local resolved
  resolved="$(resolve_path "$system")"
  # The managed copy itself is on PATH: never link it to itself or adopt it as the system tool.
  [ "$resolved" != "$dest" ] || return 1
  if [ -L "$dest" ] && [ "$(resolve_path "$dest")" = "$resolved" ]; then
    printf '%s\n' "linked:$resolved" > "$marker"
    echo "Linked $tool -> $resolved"
    return 0
  fi
  rm -f "$dest"
  if ln -s "$resolved" "$dest"; then
    printf '%s\n' "linked:$resolved" > "$marker"
    echo "Linked $tool -> $resolved"
    return 0
  fi
  return 1
}

install_tool_file() {
  local tool="$1" source="$2" marker="$3" marker_value="$4"
  local dest="$tools_bin/$tool" tmp="$tools_bin/.$tool.$$.tmp"
  if [ -x "$dest" ] && [ "$(cat "$marker" 2>/dev/null || true)" = "$marker_value" ]; then return 0; fi
  if ! cp "$source" "$tmp" 2>/dev/null || ! chmod 755 "$tmp" || ! mv -f "$tmp" "$dest"; then
    rm -f "$tmp"
    return 1
  fi
  printf '%s\n' "$marker_value" > "$marker"
  case "$marker_value" in
    source:*) echo "Installed $tool (compiled locally) -> $dest" ;;
    *) echo "Installed $tool -> $dest" ;;
  esac
}

install_rust_tool() {
  local tool="$1" repo="$2" candidates="$3" tag="$4" expected_sha="$5" source_path="$6"
  local asset="${repo##*/}"
  local dest="$tools_bin/$tool"
  local marker="$tools_bin/.$tool.installed"
  if [ -n "$source_path" ] && [ -x "$source_path" ]; then
    if install_tool_file "$tool" "$source_path" "$marker" "source:$source_path"; then return 0; fi
  fi
  if [ -x "$dest" ]; then
    local installed
    installed="$(cat "$marker" 2>/dev/null || true)"
    if [ "$installed" = "asset:$tag" ]; then return 0; fi
    case "$installed" in
      linked:*)
        if [ "${installed#linked:}" != "$dest" ] && [ -x "${installed#linked:}" ]; then return 0; fi
        ;;
    esac
  fi
  local candidate system
  for candidate in $candidates; do
    if system="$(command -v "$candidate" 2>/dev/null)"; then
      [ -n "$system" ] || continue
      if link_system_tool "$tool" "$dest" "$marker" "$system"; then return 0; fi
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
  printf '%s\n' "asset:$tag" > "$marker"
  echo "Installed $tool -> $dest"
}

install_rust_tool rg BurntSushi/ripgrep "rg" "16.0.0" "$(rust_tool_sha rg)" "$rg_source_path" \
  || echo "Note: could not preinstall rg; free-pi-cli will download it on first use."
install_rust_tool fd sharkdp/fd "fd fdfind" "v10.5.2" "$(rust_tool_sha fd)" "$fd_source_path" \
  || echo "Note: could not preinstall fd; free-pi-cli will download it on first use."

# RTK (Rust Token Killer) compresses bash tool output. Build the Apache-2.0
# rtk-oss v1.4.0 core from source locally; if that fails, fall back to the
# pinned release asset (SHA-256 verified) or a valid system rtk.
rtk_sha() {
  case "${arch_str}-${platform_suffix}" in
    aarch64-apple-darwin) printf '%s' 'a8914701b8b7406924b48f2427e819c79fc6e0a56c7f4ef871301cf4fe1b56cc' ;;
    x86_64-apple-darwin) printf '%s' '30c5fb9f9a72008fc0b66788035157cce4d8ff27e8d48bc52ce135fdcc5a615e' ;;
    aarch64-unknown-linux-musl) printf '%s' '0e36be83aaffe3e7d035547b5c7bd496c27c9b1d0956353ed47fcae39f9f3f08' ;;
    x86_64-unknown-linux-musl) printf '%s' '73a40ba6c7a1c4d2dc92f59976dfb043203e52d714d20efc906297a254a7a838' ;;
  esac
}

install_rtk_tool() {
  local dest="$tools_bin/rtk" url tmpdir found dest_tmp actual_sha expected_sha system marker installed
  marker="$tools_bin/.rtk.installed"
  if [ -n "$rtk_source_path" ] && [ -x "$rtk_source_path" ]; then
    if install_tool_file rtk "$rtk_source_path" "$marker" "source:$rtk_source_path"; then return 0; fi
  fi
  if [ -x "$dest" ]; then
    installed="$(cat "$marker" 2>/dev/null || true)"
    if [ "$installed" = "asset:v1.4.0" ]; then return 0; fi
    case "$installed" in
      linked:*)
        if [ "${installed#linked:}" != "$dest" ] && [ -x "${installed#linked:}" ]; then return 0; fi
        ;;
    esac
  fi
  if system="$(command -v rtk 2>/dev/null)"; then
    local resolved
    resolved="$(resolve_path "$system")"
    if [ "$resolved" != "$dest" ] && "$resolved" gain --help >/dev/null 2>&1; then
      if link_system_tool rtk "$dest" "$marker" "$resolved"; then return 0; fi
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
  printf '%s\n' "asset:v1.4.0" > "$marker"
  echo "Installed rtk -> $dest"
}

install_rtk_tool || echo "Note: could not preinstall rtk; bash commands will run without RTK compression."

case ":$PATH:" in
  *":$dir:"*) ;;
  *) echo "Note: add $dir to PATH: export PATH=\"$dir:\$PATH\"" ;;
esac
echo "Installed $target"
}

main "$@"
