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
(cd "$SRC_DIR" && bun install >/dev/null)

target="$dir/free-pi-cli"
tmp="$dir/.free-pi-cli.$$.tmp"
trap 'rm -f "$tmp"' EXIT

# Dark theme only: the pi SDK always reads dark.json and light.json. Drop the light
# built-in so only dark.json is needed and listed.
pi_dist_dir="$SRC_DIR/node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive"
theme_js="$pi_dist_dir/theme/theme.js"
sed -i '/const lightPath = path.join(themesDir, "light.json");/d; /light: JSON.parse(stripBom(fs.readFileSync(lightPath, "utf-8"))),/d' "$theme_js"
# Remove the Theme row from the /settings menu (theme switching is disabled).
selector_js="$pi_dist_dir/components/settings-selector.js"
bun -e '
const fs = require("fs");
const p = process.argv[1];
const s = fs.readFileSync(p, "utf8").replace(/\n\s*\{\s*id: "theme",[\s\S]*?new ThemeSubmenu\([^\n]*\),\s*\},/, "");
fs.writeFileSync(p, s);
' "$selector_js"
grep -q 'id: "theme"' "$selector_js" && die "failed to remove the theme setting"

echo "Building standalone binary..."
(cd "$SRC_DIR" && bun build src/index.ts --compile --outfile "$tmp" >/dev/null) \
  || die "build failed"
# Copy the pi SDK runtime assets (themes, export templates, images) next to the user's data dir.
pi_pkg="$SRC_DIR/node_modules/@earendil-works/pi-coding-agent"
pi_dist="$pi_pkg/dist"
runtime="${XDG_DATA_HOME:-$HOME/.local/share}/free-pi-cli/runtime"
rm -rf "$runtime"
mkdir -p "$runtime/theme" "$runtime/assets" "$runtime/export-html"
cp "$pi_dist/modes/interactive/theme/dark.json" "$runtime/theme/dark.json"
cp "$pi_dist/modes/interactive/assets/"* "$runtime/assets/"
cp -r "$pi_dist/core/export-html/." "$runtime/export-html/"
cp "$pi_pkg/package.json" "$pi_pkg/README.md" "$pi_pkg/CHANGELOG.md" "$runtime/"
cp -r "$pi_pkg/docs" "$pi_pkg/examples" "$runtime/"
# photon.js looks for its wasm next to the executable.
cp "$SRC_DIR/node_modules/@silvia-odwyer/photon-node/photon_rs_bg.wasm" "$dir/photon_rs_bg.wasm"

chmod 755 "$tmp"
mv -f "$tmp" "$target"
trap - EXIT

case ":$PATH:" in
  *":$dir:"*) ;;
  *) echo "Note: add $dir to PATH: export PATH=\"$dir:\$PATH\"" ;;
esac
echo "Installed $target"
