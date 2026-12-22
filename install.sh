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
# Set FREEPI_AOT=1 to use Bun --aot (slower build, faster startup); the default fast build
# uses --minify (~0.5 s instead of ~18 s).
# Bump CACHE_VERSION when the SDK patches or the cached runtime layout change.
CACHE_VERSION=2
commit="$(git -C "$SRC_DIR" rev-parse --short=12 HEAD)"
if [ "${FREEPI_AOT:-0}" = "1" ]; then
  if bun build --help 2>&1 | grep -- '--aot' >/dev/null; then
    build_kind="aot"
  else
    echo "install.sh: this Bun does not support --aot; using the fast build." >&2
    build_kind="fast"
  fi
else
  build_kind="fast"
fi
cache_root="${FREEPI_BUILD_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/free-pi-cli-build}"
cache_tag="${os}-${arch_str}-bun$(bun --version)-${build_kind}"
cache_dir="$cache_root/${commit}-${cache_tag}-v${CACHE_VERSION}"
cache_ok() {
  [ -x "$cache_dir/free-pi-cli" ] && [ -f "$cache_dir/photon_rs_bg.wasm" ] && [ -d "$cache_dir/runtime" ] \
    && [ -f "$cache_dir/runtime/theme/dark.json" ] && [ -f "$cache_dir/runtime/package.json" ]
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
    (cd "$SRC_DIR" && bun install >/dev/null)

    # Dark theme only: the pi SDK always reads dark.json and light.json. Drop the light
    # built-in so only dark.json is needed and listed.
    pi_dist_dir="$SRC_DIR/node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive"
    theme_js="$pi_dist_dir/theme/theme.js"
    bun -e '
  const fs = require("fs");
  const p = process.argv[1];
  const s = fs.readFileSync(p, "utf8");
  const kept = s.split("\n").filter((line) => !line.includes("const lightPath = path.join(themesDir, \"light.json\");") && !line.includes("light: JSON.parse(stripBom(fs.readFileSync(lightPath, \"utf-8\"))),") );
  fs.writeFileSync(p, kept.join("\n"));
  ' "$theme_js"
    # Remove the Theme row from the /settings menu (theme switching is disabled).
    selector_js="$pi_dist_dir/components/settings-selector.js"
    bun -e '
  const fs = require("fs");
  const p = process.argv[1];
  const s = fs.readFileSync(p, "utf8").replace(/\n\s*\{\s*id: "theme",[\s\S]*?new ThemeSubmenu\([^\n]*\),\s*\},/, "");
  fs.writeFileSync(p, s);
  ' "$selector_js"
    grep -q 'id: "theme"' "$selector_js" && die "failed to remove the theme setting"

    # The SDK eagerly imports all highlight.js languages in the background after the first
    # render (~180 ms CPU and ~10 MB RSS under Bun). The 21 common languages are already
    # registered eagerly; keep those and drop the all-languages call for this minimal fork.
    interactive_js="$pi_dist_dir/interactive-mode.js"
    bun -e '
  const fs = require("fs");
  const p = process.argv[1];
  const s = fs.readFileSync(p, "utf8");
  const re = /\n\s*void loadAllHighlightLanguages\(\)\.then\(\(\) => \{[\s\S]*?\}\);/;
  const out = s.replace(re, "\n        // loadAllHighlightLanguages disabled in free-pi-cli minimal build");
  if (out !== s) fs.writeFileSync(p, out);
  ' "$interactive_js"

    # Gravity's pixel SDK imports axios at module load only for its unused GravityClient ad API;
    # the terminal pixel itself uses fetch. Stubbing that import removes ~90 ms and the axios
    # module graph from every compiled startup while keeping the Gravity SDK pixel intact.
    gravity_dist="$SRC_DIR/node_modules/@gravity-ai/api/dist"
    bun -e '
  const fs = require("fs");
  const path = require("path");
  const dir = process.argv[1];
  const stub = "const axios = { create() { throw new Error(\"GravityClient is not used by free-pi-cli\"); }, isAxiosError() { return false; } };";
  const mjs = path.join(dir, "index.mjs");
  if (fs.existsSync(mjs)) {
    const s = fs.readFileSync(mjs, "utf8");
    if (s.includes("import axios from \"axios\";")) fs.writeFileSync(mjs, s.replace("import axios from \"axios\";", stub));
  }
  const cjs = path.join(dir, "index.js");
  if (fs.existsSync(cjs)) {
    const s = fs.readFileSync(cjs, "utf8");
    const needle = "var import_axios = __toESM(require(\"axios\"));";
    if (s.includes(needle)) {
      fs.writeFileSync(cjs, s.replace(needle, "var import_axios = { default: { create() { throw new Error(\"GravityClient is not used by free-pi-cli\"); }, isAxiosError() { return false; } } };"));
    }
  }
  ' "$gravity_dist"

    build_dir="$cache_root/.tmp-$$"
    rm -rf "$build_dir"
    mkdir -p "$build_dir/runtime/theme" "$build_dir/runtime/assets" "$build_dir/runtime/export-html"
    echo "Building standalone binary ($build_kind)..."
    if [ "$build_kind" = "aot" ]; then
      # --aot compiles to machine code at build time: startup drops from ~400 ms to ~30 ms,
      # but the compile takes ~18 s. Fall back to the fast build if it still fails.
      if ! (cd "$SRC_DIR" && bun build src/index.ts --compile --aot --outfile "$build_dir/free-pi-cli" >/dev/null); then
        echo "install.sh: AOT build failed; falling back to the fast build." >&2
        if ! (cd "$SRC_DIR" && bun build src/index.ts --compile --minify --outfile "$build_dir/free-pi-cli" >/dev/null); then
          (cd "$SRC_DIR" && bun build src/index.ts --compile --outfile "$build_dir/free-pi-cli" >/dev/null) \
            || die "build failed"
        fi
      fi
    else
      # Fast default: minified compile takes ~0.5 s. Older Bun without --minify falls back to plain compile.
      if ! (cd "$SRC_DIR" && bun build src/index.ts --compile --minify --outfile "$build_dir/free-pi-cli" >/dev/null); then
        (cd "$SRC_DIR" && bun build src/index.ts --compile --outfile "$build_dir/free-pi-cli" >/dev/null) \
          || die "build failed"
      fi
    fi

    # Cache pi SDK runtime assets (themes, export templates, images) and photon wasm with the binary.
    pi_pkg="$SRC_DIR/node_modules/@earendil-works/pi-coding-agent"
    pi_dist="$pi_pkg/dist"
    cp "$pi_dist/modes/interactive/theme/dark.json" "$build_dir/runtime/theme/dark.json"
    cp "$pi_dist/modes/interactive/assets/"* "$build_dir/runtime/assets/"
    cp -r "$pi_dist/core/export-html/." "$build_dir/runtime/export-html/"
    cp "$pi_pkg/package.json" "$pi_pkg/README.md" "$pi_pkg/CHANGELOG.md" "$build_dir/runtime/"
    cp -r "$pi_pkg/docs" "$pi_pkg/examples" "$build_dir/runtime/"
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

case ":$PATH:" in
  *":$dir:"*) ;;
  *) echo "Note: add $dir to PATH: export PATH=\"$dir:\$PATH\"" ;;
esac
echo "Installed $target"
