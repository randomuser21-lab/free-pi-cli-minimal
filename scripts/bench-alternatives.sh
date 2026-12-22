#!/usr/bin/env bash
# Benchmark all grep/find alternatives on a quiet machine and write a full Markdown report.
#
# Usage:
#   ./scripts/bench-alternatives.sh
#   BENCH_DIR=/tmp/bench-alt RUNS=15 ./scripts/bench-alternatives.sh
#   SKIP_BUILD=1 BENCH_DIR=/tmp/bench-alt REPORT_PATH=/tmp/report.md ./scripts/bench-alternatives.sh
#
# Prerequisites (Linux recommended, x86_64 or aarch64):
#   build-essential git curl tar unzip python3
#   rustup + cargo/rustc (recent), go, node + npm
#   for supergrep only: autoconf automake autopoint gettext gperf m4 texinfo
#   (Debian/Ubuntu: sudo apt-get install build-essential git curl tar unzip python3 \
#      autoconf automake autopoint gettext gperf m4 texinfo)
#   Nim is optional: fastfind compiles from source when nim is available, else uses its release binary.
#   protoc is downloaded automatically for fast_code_search if missing.
#
# The script refuses to benchmark when the 1-minute load average is above
# MAX_LOAD_FACTOR * CPU cores (default 0.5). Set ALLOW_LOADED=1 to bypass.
# Results and full build logs are kept in $BENCH_DIR (default /tmp/freepi-bench-alts).

set -Eeuo pipefail

WORK="${BENCH_DIR:-/tmp/freepi-bench-alts}"
RUNS="${RUNS:-9}"
WARM="${WARM:-2}"
JOBS="${JOBS:-$(getconf _NPROCESSORS_ONLN 2>/dev/null || nproc 2>/dev/null || echo 4)}"
MAX_LOAD_FACTOR="${MAX_LOAD_FACTOR:-0.5}"
ALLOW_LOADED="${ALLOW_LOADED:-0}"
SKIP_BUILD="${SKIP_BUILD:-0}"
REBUILD="${REBUILD:-0}"
PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPORT_PATH="${REPORT_PATH:-$WORK/BENCH_REPORT.md}"
CORPUS_DIR="${CORPUS_DIR:-$WORK/corpus}"
BIG_FILE="${BIG_FILE:-$WORK/big.txt}"

mkdir -p "$WORK"/{bin,logs,indices,home}
cd "$WORK"
STATUS_FILE="$WORK/build_status.tsv"
: > "$STATUS_FILE"
export WORK RUNS WARM JOBS CORPUS_DIR BIG_FILE REPORT_PATH PROJECT_ROOT STATUS_FILE

log() { printf '[bench %s] %s\n' "$(date +%H:%M:%S)" "$*" >&2; }
die() { log "ERREUR: $*"; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }
record() { printf '%s\t%s\t%s\t%s\n' "$1" "$2" "$3" "${4:-}" >> "$STATUS_FILE"; }

get_load1() {
  if [ -r /proc/loadavg ]; then
    awk '{print $1}' /proc/loadavg
  elif have sysctl; then
    sysctl -n vm.loadavg 2>/dev/null | awk '{print $2}'
  else
    echo 0
  fi
}

CORES="$(getconf _NPROCESSORS_ONLN 2>/dev/null || nproc 2>/dev/null || echo 1)"
LOAD1="$(get_load1 || echo 0)"
LOAD_LIMIT="$(awk -v n="$CORES" -v f="$MAX_LOAD_FACTOR" 'BEGIN{printf "%.2f", n*f}')"
if awk -v l="$LOAD1" -v lim="$LOAD_LIMIT" 'BEGIN{exit !(l>lim)}'; then
  log "AVERTISSEMENT: load1=$LOAD1 > limite $LOAD_LIMIT (${CORES} CPU x $MAX_LOAD_FACTOR)."
  if [ "$ALLOW_LOADED" != "1" ]; then
    log "Machine considérée comme surchargée. Relancez sur une machine calme ou définissez ALLOW_LOADED=1."
    exit 2
  fi
fi

for tool in git curl tar unzip python3; do
  have "$tool" || die "outil requis manquant: $tool"
done

if [ "$SKIP_BUILD" != "1" ]; then
  for tool in cargo rustc go make; do
    have "$tool" || log "AVERTISSEMENT: $tool absent, les projets concernés seront ignorés."
  done
  have node || log "AVERTISSEMENT: node absent, le benchmark fff in-process sera ignoré."
fi

AVAIL_KB="$(df -Pk "$WORK" | awk 'NR==2{print $4}')"
if [ "${AVAIL_KB:-0}" -lt 6000000 ]; then
  log "AVERTISSEMENT: moins de 6 Gio libres dans $WORK (${AVAIL_KB} Ko)."
fi

clone_repo() {
  local url="$1" dir="$2" ref="${3:-}"
  if [ -d "$dir/.git" ]; then return 0; fi
  mkdir -p "$(dirname "$dir")"
  if [ -n "$ref" ] && git clone -q --depth 1 --branch "$ref" "$url" "$dir" 2>>"$WORK/logs/clone.log"; then
    return 0
  fi
  rm -rf "$dir"
  git clone -q --depth 1 "$url" "$dir" >>"$WORK/logs/clone.log" 2>&1
}

repo_ver() { git -C "$1" rev-parse --short HEAD 2>/dev/null || echo "?"; }

build_rg() {
  if have cargo; then
    clone_repo https://github.com/BurntSushi/ripgrep.git "$WORK/src/ripgrep" 14.1.1 || true
    if [ -d "$WORK/src/ripgrep" ] && (cd "$WORK/src/ripgrep" && CARGO_TARGET_DIR="$WORK/target-cargo" cargo build --release) >"$WORK/logs/build-rg.log" 2>&1; then
      cp "$WORK/target-cargo/release/rg" "$WORK/bin/rg"
      record rg built "ripgrep $(repo_ver "$WORK/src/ripgrep")" "source cargo"
      return
    fi
  fi
  record rg skipped "" "build source impossible (cargo absent ou échec)"
}

build_fd() {
  if have cargo; then
    clone_repo https://github.com/sharkdp/fd.git "$WORK/src/fd" v10.5.2 || true
    if [ -d "$WORK/src/fd" ] && (cd "$WORK/src/fd" && CARGO_TARGET_DIR="$WORK/target-cargo" cargo build --release) >"$WORK/logs/build-fd.log" 2>&1; then
      cp "$WORK/target-cargo/release/fd" "$WORK/bin/fd"
      record fd built "fd $(repo_ver "$WORK/src/fd")" "source cargo"
      return
    fi
  fi
  record fd skipped "" "build source impossible"
}

build_bfs() {
  local tarball="$WORK/src/bfs-4.1.7.tar.gz" dir="$WORK/src/bfs-4.1.7"
  mkdir -p "$WORK/src"
  if [ ! -x "$WORK/bin/bfs" ]; then
    if [ ! -f "$tarball" ]; then
      curl -fsSL -o "$tarball" https://github.com/tavianator/bfs/releases/download/4.1.7/bfs-4.1.7.tar.gz >>"$WORK/logs/build-bfs.log" 2>&1 || true
    fi
    if [ -f "$tarball" ]; then
      rm -rf "$dir"
      mkdir -p "$dir"
      tar -xzf "$tarball" -C "$dir" >>"$WORK/logs/build-bfs.log" 2>&1 || true
      if [ -f "$dir/Makefile" ] && (cd "$dir" && ./configure >>"$WORK/logs/build-bfs.log" 2>&1 && make -j"$JOBS" >>"$WORK/logs/build-bfs.log" 2>&1); then
        cp "$dir/bin/bfs" "$WORK/bin/bfs"
      fi
    fi
  fi
  if [ -x "$WORK/bin/bfs" ]; then
    record bfs built "bfs $(repo_ver "$dir")" "source tarball"
  else
    record bfs skipped "" "build bfs impossible"
  fi
}

build_fgr() {
  if ! have cargo; then record fgr skipped "" "cargo absent"; return; fi
  clone_repo https://github.com/gmilano/fast-grep-rust.git "$WORK/src/fast-grep-rust" v0.5.0 || true
  if [ -d "$WORK/src/fast-grep-rust" ] && (cd "$WORK/src/fast-grep-rust" && CARGO_TARGET_DIR="$WORK/target-cargo" cargo build --release) >"$WORK/logs/build-fgr.log" 2>&1; then
    cp "$WORK/target-cargo/release/fgr" "$WORK/bin/fgr"
    record fgr built "fgr $(repo_ver "$WORK/src/fast-grep-rust")" "source cargo"
  else
    record fgr failed "" "voir logs/build-fgr.log"
  fi
}

build_ugrep() {
  clone_repo https://github.com/Genivia/ugrep.git "$WORK/src/ugrep" v7.8.5 || true
  if [ -d "$WORK/src/ugrep" ]; then
    # Avoid make trying to rerun aclocal/automake when autotools are absent.
    (cd "$WORK/src/ugrep" && touch configure.ac && sleep 1 && touch aclocal.m4 Makefile.in configure config.h.in \
      && ./configure --disable-shared CXXFLAGS='-O3 -march=native' CFLAGS='-O3 -march=native' \
      && make -j"$JOBS") >"$WORK/logs/build-ugrep.log" 2>&1 || true
    if [ -x "$WORK/src/ugrep/src/ugrep" ]; then
      cp "$WORK/src/ugrep/src/ugrep" "$WORK/bin/ugrep"
      record ugrep built "ugrep $(repo_ver "$WORK/src/ugrep")" "source C++"
    else
      record ugrep failed "" "voir logs/build-ugrep.log"
    fi
  else
    record ugrep failed "" "clone impossible"
  fi
}

build_supergrep() {
  local missing=""
  for t in autoconf automake autopoint gettext gperf m4 makeinfo; do have "$t" || missing="$missing $t"; done
  if [ -n "$missing" ]; then
    record supergrep skipped "" "outils manquants:$missing"
    return
  fi
  clone_repo https://github.com/dtwlin/grep.git "$WORK/src/supergrep" || true
  if [ -d "$WORK/src/supergrep" ]; then
    if ! (cd "$WORK/src/supergrep" \
      && ./bootstrap --skip-po \
      && ./configure CFLAGS='-O3 -march=native' \
      && make -C src -j"$JOBS") >"$WORK/logs/build-supergrep.log" 2>&1; then
      # Fallback: gnulib submodule clone from savannah can be slow/flaky.
      rm -rf "$WORK/src/supergrep/gnulib"
      git clone -q --depth 1 https://github.com/coreutils/gnulib.git "$WORK/src/supergrep/gnulib" >>"$WORK/logs/build-supergrep.log" 2>&1 || true
      if [ -d "$WORK/src/supergrep/gnulib" ]; then
        (cd "$WORK/src/supergrep" \
          && ./bootstrap --skip-po --gnulib-srcdir=gnulib \
          && ./configure CFLAGS='-O3 -march=native' \
          && make -C src -j"$JOBS") >>"$WORK/logs/build-supergrep.log" 2>&1 || true
      fi
    fi
    if [ -x "$WORK/src/supergrep/src/grep" ]; then
      cp "$WORK/src/supergrep/src/grep" "$WORK/bin/supergrep-grep"
      record supergrep built "GNU grep fork $(repo_ver "$WORK/src/supergrep")" "source autotools"
    else
      record supergrep failed "" "voir logs/build-supergrep.log"
    fi
  else
    record supergrep failed "" "clone impossible"
  fi
}

build_scry() {
  clone_repo https://github.com/kaiwencui/scry.git "$WORK/src/scry" || true
  if [ -d "$WORK/src/scry" ] && (cd "$WORK/src/scry" && make -j"$JOBS" scry) >"$WORK/logs/build-scry.log" 2>&1; then
    cp "$WORK/src/scry/scry" "$WORK/bin/scry"
    record scry built "scry $(repo_ver "$WORK/src/scry")" "source C++23"
  else
    record scry failed "" "voir logs/build-scry.log"
  fi
}

build_zoekt() {
  if ! have go; then record zoekt skipped "" "go absent"; return; fi
  clone_repo https://github.com/sourcegraph/zoekt.git "$WORK/src/zoekt" || true
  if [ -d "$WORK/src/zoekt" ] && (cd "$WORK/src/zoekt" \
      && go build -o "$WORK/bin/zoekt" ./cmd/zoekt \
      && go build -o "$WORK/bin/zoekt-git-index" ./cmd/zoekt-git-index) >"$WORK/logs/build-zoekt.log" 2>&1; then
    record zoekt built "zoekt $(repo_ver "$WORK/src/zoekt")" "source go"
  else
    record zoekt failed "" "voir logs/build-zoekt.log"
  fi
}

build_fcs() {
  local protoc_bin="${PROTOC:-}"
  if ! have cargo; then record fast_code_search skipped "" "cargo absent"; return; fi
  clone_repo https://github.com/jburrow/fast_code_search.git "$WORK/src/fast_code_search" v0.26.1 || true
  if [ ! -d "$WORK/src/fast_code_search" ]; then record fast_code_search failed "" "clone impossible"; return; fi
  if [ -z "$protoc_bin" ]; then
    if have protoc; then
      protoc_bin="$(command -v protoc)"
    else
      local arch os_name zip_name
      arch="$(uname -m)"
      os_name="$(uname -s)"
      case "$os_name:$arch" in
        Linux:x86_64) zip_name="linux-x86_64" ;;
        Linux:aarch64|Linux:arm64) zip_name="linux-aarch_64" ;;
        Darwin:x86_64) zip_name="osx-x86_64" ;;
        Darwin:arm64|Darwin:aarch64) zip_name="osx-aarch_64" ;;
        *) zip_name="" ;;
      esac
      if [ -n "$zip_name" ]; then
        mkdir -p "$WORK/tools/protoc"
        if [ ! -x "$WORK/tools/protoc/bin/protoc" ]; then
          if curl -fsSL -o "$WORK/tools/protoc.zip" "https://github.com/protocolbuffers/protobuf/releases/download/v37.1/protoc-37.1-${zip_name}.zip" >>"$WORK/logs/build-fcs.log" 2>&1 \
            && unzip -q -o "$WORK/tools/protoc.zip" -d "$WORK/tools/protoc" >>"$WORK/logs/build-fcs.log" 2>&1; then
            chmod +x "$WORK/tools/protoc/bin/protoc" 2>/dev/null || true
          fi
        fi
        [ -x "$WORK/tools/protoc/bin/protoc" ] && protoc_bin="$WORK/tools/protoc/bin/protoc"
      fi
    fi
  fi
  if [ -z "$protoc_bin" ]; then record fast_code_search skipped "" "protoc absent"; return; fi
  if (cd "$WORK/src/fast_code_search" && PROTOC="$protoc_bin" CARGO_TARGET_DIR="$WORK/target-cargo" cargo build --release --bin fcs --bin fast_code_search_server) >"$WORK/logs/build-fcs.log" 2>&1; then
    cp "$WORK/target-cargo/release/fcs" "$WORK/bin/fcs"
    cp "$WORK/target-cargo/release/fast_code_search_server" "$WORK/bin/fast_code_search_server"
    record fast_code_search built "fcs $(repo_ver "$WORK/src/fast_code_search")" "source cargo + protoc"
  else
    record fast_code_search failed "" "voir logs/build-fcs.log"
  fi
}

build_fdf() {
  if ! have cargo; then record fdf skipped "" "cargo absent"; return; fi
  clone_repo https://github.com/alexcu2718/fdf.git "$WORK/src/fdf" || true
  if [ -d "$WORK/src/fdf" ] && (cd "$WORK/src/fdf" && CARGO_TARGET_DIR="$WORK/target-cargo" cargo build --release) >"$WORK/logs/build-fdf.log" 2>&1; then
    cp "$WORK/target-cargo/release/fdf" "$WORK/bin/fdf"
    record fdf built "fdf $(repo_ver "$WORK/src/fdf")" "source cargo"
  else
    record fdf failed "" "voir logs/build-fdf.log"
  fi
}

build_fastfind() {
  local arch tar_name
  arch="$(uname -m)"
  case "$arch" in
    x86_64) tar_name="linux-glibc-amd64" ;;
    aarch64|arm64) tar_name="linux-glibc-arm64" ;;
    *) tar_name="" ;;
  esac
  if have nim; then
    clone_repo https://github.com/RobertFlexx/fastfind.git "$WORK/src/fastfind" v2.5.2 || true
    if [ -d "$WORK/src/fastfind" ] && (cd "$WORK/src/fastfind" && nim c -d:release --mm:orc --threads:on -d:lto --opt:speed --passC:-O3 --passC:-march=native --passC:-flto --passL:-flto -o:"$WORK/bin/ff" src/ff.nim) >"$WORK/logs/build-fastfind.log" 2>&1; then
      record fastfind built "fastfind $(repo_ver "$WORK/src/fastfind")" "source nim"
      return
    fi
  fi
  if [ -n "$tar_name" ]; then
    mkdir -p "$WORK/src/fastfind-release"
    if curl -fsSL -o "$WORK/src/fastfind-release.tar.gz" "https://github.com/RobertFlexx/fastfind/releases/download/v2.5.2/fastfind-${tar_name}.tar.gz" >>"$WORK/logs/build-fastfind.log" 2>&1 \
      && tar -xzf "$WORK/src/fastfind-release.tar.gz" -C "$WORK/src/fastfind-release" >>"$WORK/logs/build-fastfind.log" 2>&1; then
      local ffbin
      ffbin="$(find "$WORK/src/fastfind-release" -type f -name ff -perm -u+x | head -1)"
      if [ -n "$ffbin" ]; then
        cp "$ffbin" "$WORK/bin/ff"
        chmod +x "$WORK/bin/ff"
        record fastfind fallback "fastfind release v2.5.2 ($tar_name)" "nim absent ou échec build, binaire release"
        return
      fi
    fi
  fi
  record fastfind failed "" "voir logs/build-fastfind.log"
}

build_pfind() {
  if ! have cargo; then record pfind skipped "" "cargo absent"; return; fi
  clone_repo https://github.com/elicpeter/pfind.git "$WORK/src/pfind" || true
  if [ -d "$WORK/src/pfind" ] && (cd "$WORK/src/pfind" && CARGO_TARGET_DIR="$WORK/target-cargo" cargo build --release) >"$WORK/logs/build-pfind.log" 2>&1; then
    cp "$WORK/target-cargo/release/pfind" "$WORK/bin/pfind"
    record pfind built "pfind $(repo_ver "$WORK/src/pfind")" "source cargo"
  else
    record pfind failed "" "voir logs/build-pfind.log"
  fi
}

build_ffind() {
  if ! have cargo; then record ffind skipped "" "cargo absent"; return; fi
  clone_repo https://github.com/Sqrilizz/ffind.git "$WORK/src/ffind" || true
  if [ -d "$WORK/src/ffind" ] && (cd "$WORK/src/ffind" && CARGO_TARGET_DIR="$WORK/target-cargo" cargo build --release) >"$WORK/logs/build-ffind.log" 2>&1; then
    cp "$WORK/target-cargo/release/ffind" "$WORK/bin/ffind"
    record ffind built "ffind $(repo_ver "$WORK/src/ffind")" "source cargo"
  else
    record ffind failed "" "voir logs/build-ffind.log"
  fi
}

build_fselect() {
  if ! have cargo; then record fselect skipped "" "cargo absent"; return; fi
  clone_repo https://github.com/jhspetersson/fselect.git "$WORK/src/fselect" || true
  if [ -d "$WORK/src/fselect" ] && (cd "$WORK/src/fselect" && CARGO_TARGET_DIR="$WORK/target-cargo" cargo build --release) >"$WORK/logs/build-fselect.log" 2>&1; then
    cp "$WORK/target-cargo/release/fselect" "$WORK/bin/fselect"
    record fselect built "fselect $(repo_ver "$WORK/src/fselect")" "source cargo"
  else
    record fselect failed "" "voir logs/build-fselect.log"
  fi
}

build_astgrep() {
  if ! have cargo; then record ast-grep skipped "" "cargo absent"; return; fi
  clone_repo https://github.com/ast-grep/ast-grep.git "$WORK/src/ast-grep" 0.51.4 || true
  if [ -d "$WORK/src/ast-grep" ] && (cd "$WORK/src/ast-grep" && CARGO_TARGET_DIR="$WORK/target-cargo" cargo build --release -p ast-grep --bin ast-grep) >"$WORK/logs/build-ast-grep.log" 2>&1; then
    cp "$WORK/target-cargo/release/ast-grep" "$WORK/bin/ast-grep"
    record ast-grep built "ast-grep $(repo_ver "$WORK/src/ast-grep")" "source cargo"
  else
    record ast-grep failed "" "voir logs/build-ast-grep.log"
  fi
}

build_fff() {
  if have npm; then
    mkdir -p "$WORK/fff"
    if (cd "$WORK/fff" && npm install --silent --no-audit --no-fund @ff-labs/fff-node@0.12.1) >"$WORK/logs/build-fff.log" 2>&1; then
      record fff built "@ff-labs/fff-node 0.12.1" "npm install"
    else
      record fff failed "" "voir logs/build-fff.log"
    fi
  else
    record fff skipped "" "npm absent"
  fi
}

FFF_DIR="${FFF_DIR:-$WORK/fff}"

detect_existing() {
  local name="$1"; shift
  for candidate in "$@"; do
    if [ -n "$candidate" ] && [ -x "$candidate" ]; then
      if [ "$candidate" != "$WORK/bin/$name" ]; then
        ln -sfn "$candidate" "$WORK/bin/$name"
      fi
      record "$name" reused "$candidate" "SKIP_BUILD=1"
      return 0
    fi
  done
  record "$name" skipped "" "introuvable (SKIP_BUILD=1)"
  return 1
}

if [ "$SKIP_BUILD" = "1" ]; then
  detect_existing rg "$WORK/bin/rg" "$HOME/.free-pi/agent/bin/rg" "$(command -v rg 2>/dev/null || true)" || true
  detect_existing fd "$WORK/bin/fd" "$HOME/.free-pi/agent/bin/fd" "$(command -v fd 2>/dev/null || true)" || true
  detect_existing bfs "$WORK/bin/bfs" "/tmp/bench/bin/bin/bfs" "$(command -v bfs 2>/dev/null || true)" || true
  detect_existing fgr "$WORK/bin/fgr" || true
  detect_existing ugrep "$WORK/bin/ugrep" || true
  detect_existing supergrep-grep "$WORK/bin/supergrep-grep" || true
  detect_existing scry "$WORK/bin/scry" || true
  detect_existing zoekt "$WORK/bin/zoekt" || true
  detect_existing zoekt-git-index "$WORK/bin/zoekt-git-index" || true
  detect_existing fcs "$WORK/bin/fcs" || true
  detect_existing fast_code_search_server "$WORK/bin/fast_code_search_server" || true
  detect_existing fdf "$WORK/bin/fdf" || true
  detect_existing ff "$WORK/bin/ff" "$WORK/bin/fastfind" || true
  detect_existing pfind "$WORK/bin/pfind" || true
  detect_existing ffind "$WORK/bin/ffind" || true
  detect_existing fselect "$WORK/bin/fselect" || true
  detect_existing ast-grep "$WORK/bin/ast-grep" "$WORK/ast-grep-bin/ast-grep" "$WORK/src/ast-grep-bin/ast-grep" || true
  if [ -d "$FFF_DIR/node_modules/@ff-labs/fff-node" ]; then
    record fff reused "$FFF_DIR" "SKIP_BUILD=1"
  elif [ -d "$PROJECT_ROOT/node_modules/@ff-labs/fff-node" ]; then
    mkdir -p "$WORK/fff"
    ln -sfn "$PROJECT_ROOT/node_modules" "$WORK/fff/node_modules"
    record fff reused "node_modules du projet" "SKIP_BUILD=1"
  else
    record fff skipped "" "paquet fff introuvable (SKIP_BUILD=1)"
  fi
else
  log "Compilation des baselines et candidats (logs dans $WORK/logs)..."
  build_rg
  build_fd
  build_bfs
  build_fgr
  build_ugrep
  build_supergrep
  build_scry
  build_zoekt
  build_fcs
  build_fdf
  build_fastfind
  build_pfind
  build_ffind
  build_fselect
  build_astgrep
  build_fff
  rm -rf "$WORK/target-cargo"
fi

if [ ! -d "$FFF_DIR/node_modules/@ff-labs/fff-node" ] && [ -d "$PROJECT_ROOT/node_modules/@ff-labs/fff-node" ]; then
  mkdir -p "$FFF_DIR"
  ln -sfn "$PROJECT_ROOT/node_modules" "$FFF_DIR/node_modules"
fi
export FFF_DIR

log "Préparation du corpus dans $CORPUS_DIR (gros fichier: $BIG_FILE)"
if [ ! -d "$CORPUS_DIR" ] || [ ! -f "$CORPUS_DIR/.hidden.ts" ] || [ "${REBUILD_CORPUS:-0}" = "1" ]; then
  if [ "${REBUILD_CORPUS:-0}" = "1" ] && [ -d "$CORPUS_DIR" ]; then rm -rf "$CORPUS_DIR"; fi
  python3 - "$CORPUS_DIR" "$BIG_FILE" <<'PY'
import os, random, sys, time
from pathlib import Path

ROOT = Path(sys.argv[1])
BIG = Path(sys.argv[2])
if not ROOT.exists():
    ROOT.mkdir(parents=True)
rng = random.Random(42)
(ROOT/'.gitignore').write_text("node_modules/\ndist/\nbuild/\n*.log\n.cache/\n\n# comment\n")

tpl_head = """// module file: {rel}
import {{ helper{i} }} from "../lib/helper{i}.ts";

export interface Options{i} {{
  name: string;
  retries: number;
  verbose?: boolean;
}}

export class Service{i} {{
  private cache = new Map<string, number>();
  constructor(private opts: Options{i}) {{}}
  async run(input: string): Promise<string> {{
    const started = Date.now();
    let total = 0;
    for (let k = 0; k < 16; k++) {{
      total += k * {n};
      if (this.opts.verbose && k % 4 === 0) console.log("step", k, input);
    }}
    return `${{input}}:${{total}}:${{Date.now() - started}}`;
  }}
}}
"""
line_pool = [
  "const value = computeFunction(input, options, {n}); // TODO refactor",
  "export function helper{n}(x: number, y: number): number {{ return x + y + {n}; }}",
  "// FIXME handle edge case {n} in parser",
  "const cacheKey = `service-${{n}}-${{input}}`; // cache lookup",
  "if (!input || input.length === 0) throw new Error('empty input');",
  "const re = /^[a-zA-Z0-9_.-]+$/; // validation",
  "logger.debug('processing item', {n}, input.length);",
  "const result = items.filter((item) => item.enabled && item.id !== {n});",
  "// function computeFunction{n} does the expensive work",
  "export const CONFIG_{n} = {{ retries: 3, timeout: 5000, enabled: true }};",
]

def make_content(i, rel, extra_tag=None):
    lines = [tpl_head.format(i=i, rel=rel, n=i)]
    for j in range(55):
        n = i*100 + j
        lines.append(rng.choice(line_pool).format(n=n))
        if j % 11 == 0:
            lines.append(f"// needle_{i}_{j} unique marker {rel}")
    if extra_tag:
        lines.append(f"// {extra_tag}")
    if i % 17 == 0:
        lines.append("const longLine = '" + ("abcdefghij" * 220) + "';")
    return "\n".join(lines) + "\n"

t0 = time.time()
files = 0
for m in range(300):
    d = ROOT/'src'/f'module-{m:03d}'
    d.mkdir(parents=True, exist_ok=True)
    for f in range(20):
        rel = f"src/module-{m:03d}/file-{f:02d}.ts"
        extra = "needle_4321" if (m in (10, 50, 250) and f == 3) else None
        (ROOT/rel).write_text(make_content(m*20+f, rel, extra))
        files += 1
(ROOT/'tests').mkdir(exist_ok=True)
for i in range(300):
    rel = f"tests/test-{i:03d}.spec.ts"
    (ROOT/rel).write_text(make_content(10000+i, rel, "spec"))
    files += 1
(ROOT/'config').mkdir(exist_ok=True)
for i in range(150):
    (ROOT/'config'/f'config-{i:03d}.json').write_text('{"name": "cfg%d", "enabled": true, "items": [1,2,3,4,5]}\n' % i)
    files += 1
(ROOT/'.hidden.ts').write_text("export const hidden = true;\n")
(ROOT/'.config').mkdir(exist_ok=True)
(ROOT/'.config'/'secret.ts').write_text("export const secret = 'needle_4321';\n")
files += 2
deep = ROOT/'src'/'deep'/'a'/'b'/'c'/'d'/'e'/'f'/'g'/'h'
deep.mkdir(parents=True, exist_ok=True)
(deep/'deep.ts').write_text(make_content(20000, 'src/deep/deep.ts'))
files += 1
for m in range(200):
    d = ROOT/'node_modules'/f'pkg-{m:03d}'
    d.mkdir(parents=True, exist_ok=True)
    for f in range(20):
        (d/f'index-{f:02d}.ts').write_text(make_content(30000+m*20+f, 'node_modules/x.ts', "TODO need for speed"))
        files += 1
(ROOT/'dist').mkdir(exist_ok=True)
for i in range(500):
    (ROOT/'dist'/f'out-{i:03d}.ts').write_text("export const build = 1; // TODO\n")
(ROOT/'logs').mkdir(exist_ok=True)
for i in range(200):
    (ROOT/'logs'/f'app-{i:03d}.log').write_text("log line TODO info\n" * 20)
print(f"corpus files={files} in {time.time()-t0:.2f}s")

if not BIG.exists() or BIG.stat().st_size < 50_000_000:
    t0 = time.time()
    BIG.parent.mkdir(parents=True, exist_ok=True)
    with BIG.open('wb') as fh:
        chunk_lines = []
        for block in range(1500):
            base = block * 1000
            for j in range(1000):
                if (base + j) % 100000 == 0:
                    chunk_lines.append(f"line {base+j:07d} BIGNEEDLE payload " + ("x" * 20) + "\n")
                else:
                    chunk_lines.append(f"line {base+j:07d} " + ("abcdefghij" * 4) + " data " + str((base+j) % 97) + "\n")
            fh.write("".join(chunk_lines).encode())
            chunk_lines = []
    print(f"big.txt {BIG.stat().st_size/1e6:.1f}MB in {time.time()-t0:.2f}s")
PY
fi

if [ ! -d "$CORPUS_DIR/.git" ]; then
  git -C "$CORPUS_DIR" init -q
fi
git -C "$CORPUS_DIR" config user.email bench@example.com 2>/dev/null || true
git -C "$CORPUS_DIR" config user.name bench 2>/dev/null || true
if ! git -C "$CORPUS_DIR" rev-parse --verify HEAD >/dev/null 2>&1; then
  git -C "$CORPUS_DIR" add -A
  git -C "$CORPUS_DIR" commit -q -m "bench corpus"
fi

if [ ! -f "$BIG_FILE" ] || [ "$(wc -c < "$BIG_FILE")" -lt 50000000 ]; then
  python3 - "$BIG_FILE" <<'PY'
import sys, time
from pathlib import Path
BIG = Path(sys.argv[1])
BIG.parent.mkdir(parents=True, exist_ok=True)
t0 = time.time()
with BIG.open('wb') as fh:
    lines = []
    for block in range(1500):
        base = block * 1000
        for j in range(1000):
            if (base + j) % 100000 == 0:
                lines.append(f"line {base+j:07d} BIGNEEDLE payload " + ("x" * 20) + "\n")
            else:
                lines.append(f"line {base+j:07d} " + ("abcdefghij" * 4) + " data " + str((base+j) % 97) + "\n")
        fh.write("".join(lines).encode())
        lines = []
print(f"big.txt {BIG.stat().st_size/1e6:.1f}MB in {time.time()-t0:.2f}s")
PY
fi

log "Lancement du benchmark et génération du rapport..."
cat > "$WORK/bench_runner.py" <<'PY'
#!/usr/bin/env python3
import json
import os
import re
import resource
import shlex
import shutil
import socket
import statistics
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

WORK = Path(os.environ.get("WORK", "/tmp/freepi-bench-alts"))
BIN = WORK / "bin"
CORPUS = Path(os.environ.get("CORPUS_DIR", str(WORK / "corpus")))
BIG = Path(os.environ.get("BIG_FILE", str(WORK / "big.txt")))
REPORT = Path(os.environ.get("REPORT_PATH", str(WORK / "BENCH_REPORT.md")))
STATUS_FILE = Path(os.environ.get("STATUS_FILE", str(WORK / "build_status.tsv")))
FFF_DIR = Path(os.environ.get("FFF_DIR", str(WORK / "fff")))
RUNS = int(os.environ.get("RUNS", "9"))
WARM = int(os.environ.get("WARM", "2"))
HOME_DIR = WORK / "home"
HOME_DIR.mkdir(parents=True, exist_ok=True)
STDOUT_TMP = WORK / "_bench_stdout"
LOGS = WORK / "logs"
LOGS.mkdir(parents=True, exist_ok=True)

BASE_ENV = os.environ.copy()
BASE_ENV["NO_COLOR"] = "1"
BASE_ENV["CLICOLOR"] = "0"
BASE_ENV["HOME"] = str(HOME_DIR)


def q(s: str) -> str:
    return shlex.quote(s)


def tool(name: str):
    p = BIN / name
    if p.is_file() and os.access(p, os.X_OK):
        return str(p)
    return shutil.which(name)


def cmd_version(cmd):
    try:
        p = subprocess.run(cmd, shell=True, capture_output=True, text=True, timeout=10)
        out = (p.stdout or p.stderr).strip().splitlines()
        return out[0].strip() if out else ""
    except Exception:
        return ""


def dir_size(path: Path) -> int:
    total = 0
    try:
        if path.is_file():
            return path.stat().st_size
        for root, _dirs, files in os.walk(path):
            for f in files:
                try:
                    total += (Path(root) / f).stat().st_size
                except OSError:
                    pass
    except Exception:
        pass
    return total


def free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


def collect_system():
    cpu_model = ""
    try:
        txt = Path("/proc/cpuinfo").read_text(errors="ignore")
        m = re.search(r"^(?:model name|Hardware|Processor)\s*:\s*(.+)$", txt, re.M)
        if m:
            cpu_model = m.group(1).strip()
    except Exception:
        pass
    if not cpu_model:
        try:
            cpu_model = Path("/proc/device-tree/model").read_text(errors="ignore").strip("\x00").strip()
        except Exception:
            pass
    if not cpu_model:
        cpu_model = cmd_version("lscpu | awk -F: '/Model name/{print $2; exit}'")
    mem_total = ""
    try:
        txt = Path("/proc/meminfo").read_text()
        m = re.search(r"MemTotal:\s*(\d+)\s*kB", txt)
        if m:
            mem_total = f"{int(m.group(1)) / 1024 / 1024:.1f} GiB"
    except Exception:
        pass
    return {
        "time_utc": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "platform": sys.platform,
        "uname": " ".join(os.uname()),
        "cpu_model": cpu_model,
        "cpu_count": os.cpu_count(),
        "mem_total": mem_total,
        "loadavg_start": list(os.getloadavg()) if hasattr(os, "getloadavg") else [],
        "disk_free_gb": round(shutil.disk_usage(WORK).free / 1e9, 2),
        "versions": {
            "rustc": cmd_version("rustc --version"),
            "cargo": cmd_version("cargo --version"),
            "go": cmd_version("go version"),
            "g++": cmd_version("g++ --version"),
            "node": cmd_version("node --version"),
            "npm": cmd_version("npm --version"),
            "python3": cmd_version("python3 --version"),
        },
    }


def collect_corpus():
    tracked = "?"
    try:
        p = subprocess.run(["git", "-C", str(CORPUS), "ls-files"], capture_output=True, text=True, timeout=20)
        if p.returncode == 0:
            tracked = str(len([x for x in p.stdout.splitlines() if x.strip()]))
    except Exception:
        pass
    commit = "?"
    try:
        p = subprocess.run(["git", "-C", str(CORPUS), "rev-parse", "--short", "HEAD"], capture_output=True, text=True, timeout=10)
        if p.returncode == 0:
            commit = p.stdout.strip()
    except Exception:
        pass
    total_bytes = 0
    total_files = 0
    for root, dirs, files in os.walk(CORPUS):
        if ".git" in dirs:
            dirs.remove(".git")
        for f in files:
            try:
                total_bytes += (Path(root) / f).stat().st_size
                total_files += 1
            except OSError:
                pass
    big_size = BIG.stat().st_size if BIG.exists() else 0
    big_lines = 0
    if BIG.exists():
        try:
            with BIG.open("rb") as fh:
                for _ in fh:
                    big_lines += 1
        except Exception:
            pass
    return {
        "path": str(CORPUS),
        "tracked_files": tracked,
        "files_excl_git": total_files,
        "bytes": total_bytes,
        "git_head": commit,
        "big_file": str(BIG),
        "big_bytes": big_size,
        "big_lines": big_lines,
    }


def timed_cmd(cmd, env, timeout=240, log_path=None):
    t0 = time.perf_counter()
    out = open(log_path, "wb") if log_path else subprocess.DEVNULL
    try:
        p = subprocess.run(cmd, shell=True, executable="/bin/bash", env=env,
                           stdout=out, stderr=subprocess.STDOUT if log_path else subprocess.DEVNULL,
                           timeout=timeout)
        rc = p.returncode
    finally:
        if log_path:
            out.close()
    return round((time.perf_counter() - t0) * 1000, 1), rc


def measure_indexes():
    res = {}
    idx_root = WORK / "indices"
    idx_root.mkdir(parents=True, exist_ok=True)
    env = BASE_ENV.copy()

    fgr = BIN / "fgr"
    if fgr.is_file():
        idx = idx_root / "fgr"
        shutil.rmtree(idx, ignore_errors=True)
        ms, rc = timed_cmd(f"{q(str(fgr))} index {q(str(CORPUS))} --output {q(str(idx))}", env,
                           timeout=300, log_path=LOGS / "index-fgr.log")
        res["fgr"] = {"ms": ms, "rc": rc, "bytes": dir_size(idx)}

    scry = BIN / "scry"
    if scry.is_file():
        cache = idx_root / "scry-cache"
        shutil.rmtree(cache, ignore_errors=True)
        e = env.copy()
        e["XDG_CACHE_HOME"] = str(cache)
        ms, rc = timed_cmd(f"{q(str(scry))} index {q(str(CORPUS))}", e, timeout=300,
                           log_path=LOGS / "index-scry.log")
        res["scry"] = {"ms": ms, "rc": rc, "bytes": dir_size(cache)}

    zoekt_idx = BIN / "zoekt-git-index"
    zoekt = BIN / "zoekt"
    if zoekt_idx.is_file() and zoekt.is_file():
        idx = idx_root / "zoekt"
        shutil.rmtree(idx, ignore_errors=True)
        ms, rc = timed_cmd(f"{q(str(zoekt_idx))} -index {q(str(idx))} -disable_ctags {q(str(CORPUS))}",
                           env, timeout=300, log_path=LOGS / "index-zoekt.log")
        res["zoekt"] = {"ms": ms, "rc": rc, "bytes": dir_size(idx)}

    fcs = BIN / "fcs"
    server = BIN / "fast_code_search_server"
    server_proc = None
    fcs_config = None
    if fcs.is_file() and server.is_file():
        web_port = free_port()
        grpc_port = free_port()
        fcs_config = WORK / "fcs-config.toml"
        fcs_idx = idx_root / "fcs.fcsidx"
        for p in [fcs_idx, Path(str(fcs_idx) + ".lock"), Path(str(fcs_idx) + ".lock.owner")]:
            try:
                p.unlink()
            except FileNotFoundError:
                pass
        fcs_config.write_text(
            "[server]\n"
            f"address = \"127.0.0.1:{grpc_port}\"\n"
            f"web_address = \"127.0.0.1:{web_port}\"\n\n"
            "[indexer]\n"
            f"paths = [{json.dumps(str(CORPUS))}]\n"
            "watch = false\n"
            f"index_path = {json.dumps(str(fcs_idx))}\n"
            "save_after_build = true\n"
        )
        logf = (LOGS / "fcs-server.log").open("wb")
        t0 = time.perf_counter()
        server_proc = subprocess.Popen([str(server), "--config", str(fcs_config), "--no-grpc"],
                                       stdout=logf, stderr=subprocess.STDOUT, env=BASE_ENV)
        ready_ms = None
        status_out = ""
        deadline = t0 + 180
        while time.perf_counter() < deadline:
            if server_proc.poll() is not None:
                break
            try:
                p = subprocess.run([str(fcs), "--config", str(fcs_config), "status"],
                                   capture_output=True, text=True, env=BASE_ENV, timeout=3)
                status_out = (p.stdout or "") + (p.stderr or "")
                if p.returncode == 0 and "ready = true" in status_out:
                    ready_ms = round((time.perf_counter() - t0) * 1000, 1)
                    break
            except Exception:
                pass
            time.sleep(0.05)
        logf.flush()
        log_path = LOGS / "fcs-server.log"
        log_txt = log_path.read_text(errors="ignore") if log_path.exists() else ""
        m = re.search(r"elapsed_secs[^0-9]*([0-9.]+)", log_txt)
        internal_s = float(m.group(1)) if m else None
        rss_kb = None
        try:
            st = Path(f"/proc/{server_proc.pid}/status").read_text()
            mm = re.search(r"VmRSS:\s*(\d+)\s*kB", st)
            if mm:
                rss_kb = int(mm.group(1))
        except Exception:
            pass
        if ready_ms is not None:
            wait_end = time.perf_counter() + 5
            while time.perf_counter() < wait_end:
                try:
                    if fcs_idx.exists() and fcs_idx.stat().st_size > 0:
                        break
                except OSError:
                    pass
                time.sleep(0.05)
        if ready_ms is not None and server_proc.poll() is None:
            res["fcs"] = {
                "ms": ready_ms,
                "internal_index_s": internal_s,
                "rss_kb": rss_kb,
                "bytes": dir_size(fcs_idx),
                "rc": 0,
                "web_port": web_port,
                "config": str(fcs_config),
            }
        else:
            res["fcs"] = {"error": "serveur non prêt", "rc": server_proc.poll(), "log": str(log_path)}
            if server_proc.poll() is None:
                server_proc.terminate()
            server_proc = None
    return res, server_proc, fcs_config


FFF_SCRIPT = r'''
import { FileFinder } from "@ff-labs/fff-node";
const BASE = process.argv[2];
const mem = () => ({ rss: Math.round(process.memoryUsage().rss / 1048576) });
const median = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
const stages = {};
let t = performance.now();
const created = FileFinder.create({ basePath: BASE });
stages.createMs = +(performance.now() - t).toFixed(2);
if (!created.ok) { console.log(JSON.stringify({ error: created.error })); process.exit(1); }
const finder = created.value;
stages.rssCreate = mem();
t = performance.now();
await finder.waitForScan(60000);
stages.waitForScanMs = +(performance.now() - t).toFixed(2);
stages.rssScan = mem();
t = performance.now();
let ready;
try { ready = await finder.waitForIndexReady(); } catch (e) { ready = { ok: false, error: String(e) }; }
stages.waitForIndexReadyMs = +(performance.now() - t).toFixed(2);
stages.indexReady = ready;
stages.rssIndexReady = mem();
const queries = [
  ["grep_needle_plain_p100", () => finder.grep("needle_4321", { mode: "plain", pageSize: 100, smartCase: false })],
  ["grep_TODO_plain_p100", () => finder.grep("TODO", { mode: "plain", pageSize: 100, smartCase: false })],
  ["grep_regex_compute_p100", () => finder.grep("computeFunction\\d+", { mode: "regex", pageSize: 100, smartCase: false })],
  ["grep_nomatch", () => finder.grep("zzz_no_such_pattern_zzz", { mode: "plain", pageSize: 100, smartCase: false })],
  ["glob_ts_p1000", () => finder.glob("*.ts", { pageSize: 1000 })],
  ["glob_spec_p1000", () => finder.glob("**/*.spec.ts", { pageSize: 1000 })],
  ["glob_module12_p1000", () => finder.glob("src/module-012/**/*.ts", { pageSize: 1000 })],
  ["glob_nomatch", () => finder.glob("*.doesnotexist", { pageSize: 1000 })],
];
const results = {};
for (const [name, fn] of queries) {
  for (let i = 0; i < 5; i++) fn();
  const ts = [];
  let last;
  for (let i = 0; i < 30; i++) { const t0 = performance.now(); last = fn(); ts.push(performance.now() - t0); }
  const ok = last?.ok;
  const v = ok ? last.value : null;
  results[name] = {
    median_ms: +median(ts).toFixed(3),
    min_ms: +Math.min(...ts).toFixed(3),
    items: v?.items?.length,
    nextCursor: v?.nextCursor ? true : false,
    ok,
  };
}
stages.rssAfterQueries = mem();
const g = finder.grep("needle_4321", { mode: "plain", pageSize: 100, smartCase: false });
const samples = g.ok ? g.value.items.map((x) => `${x.relativePath}:${x.lineNumber}: ${x.lineContent}`) : [];
finder.destroy();
stages.rssAfterDestroy = mem();
console.log(JSON.stringify({ stages, results, samples }, null, 2));
'''


def measure_fff():
    if not shutil.which("node") or not (FFF_DIR / "node_modules" / "@ff-labs" / "fff-node").exists():
        return {"error": "node ou paquet @ff-labs/fff-node absent"}
    script = FFF_DIR / "fff_bench.mjs"
    script.write_text(FFF_SCRIPT)
    try:
        p = subprocess.run(["node", str(script), str(CORPUS)], cwd=str(FFF_DIR),
                           capture_output=True, text=True, timeout=180)
        out = p.stdout.strip()
        start = out.find("{")
        if p.returncode != 0 or start < 0:
            return {"error": (p.stderr or p.stdout or "échec node")[:500]}
        return json.loads(out[start:])
    except Exception as e:
        return {"error": str(e)}


def build_cases(fcs_ready: bool, fcs_config):
    cases = []
    def add(group, name, tool_name, cmd):
        cases.append({"group": group, "name": name, "tool": tool_name, "cmd": cmd})

    RG = tool("rg")
    FD = tool("fd")
    BFS = tool("bfs")
    FGR = tool("fgr")
    UGREP = tool("ugrep")
    SUPER = tool("supergrep-grep")
    SCRY = tool("scry")
    ZOEKT = tool("zoekt")
    FCS = tool("fcs")
    FDF = tool("fdf")
    FF = tool("ff")
    FFIND = tool("ffind")
    PFIND = tool("pfind")
    FSELECT = tool("fselect")
    AST = tool("ast-grep")

    fgr_index = (WORK / "indices" / "fgr").exists()
    scry_index = (WORK / "indices" / "scry-cache").exists()
    zoekt_index = (WORK / "indices" / "zoekt").exists()
    fcs_ok = bool(fcs_ready and FCS and fcs_config and Path(fcs_config).exists())

    def grep_commands(pattern, ci, bigfile=False, limit=False, regex=False):
        target = q(str(BIG)) if bigfile else q(str(CORPUS))
        p = q(pattern)
        ci_flag = "-i" if ci else ""
        ci_flag_end = f" {ci_flag}" if ci_flag else ""
        head = " | head -n 100" if limit else ""
        cmds = {}
        if RG:
            cmds["rg"] = f"{q(RG)} --line-number --color=never --hidden{ci_flag_end} -- {p} {target}"
        if SUPER:
            sg_pat = pattern.replace(r"\d", "[0-9]") if regex else pattern
            sg_ere = "-E" if regex else ""
            if bigfile:
                cmds["supergrep"] = f"{q(SUPER)} -nI {sg_ere} --color=never{ci_flag_end} -- {q(sg_pat)} {q(str(BIG))}"
            else:
                cmds["supergrep"] = (f"{q(SUPER)} -rnI {sg_ere} --color=never{ci_flag_end} "
                                     f"--exclude-dir=.git --exclude-dir=node_modules --exclude-dir=dist "
                                     f"--exclude-dir=build --exclude-dir=.cache --exclude-dir=logs "
                                     f"--exclude='*.log' -- {q(sg_pat)} {q(str(CORPUS))}")
        if UGREP:
            cmds["ugrep"] = f"{q(UGREP)} -rn --color=never --hidden --ignore-files{ci_flag_end} -- {p} {target}"
        if FGR:
            cmds["fgr_scan"] = f"{q(FGR)} --no-index --format grep --hidden{ci_flag_end} -- {p} {target}"
            if fgr_index and not bigfile:
                cmds["fgr_index"] = (f"{q(FGR)} --index {q(str(WORK / 'indices' / 'fgr'))} --no-auto-update "
                                     f"--format grep --hidden{ci_flag_end} -- {p} {q(str(CORPUS))}")
        if SCRY:
            if bigfile:
                cmds["scry_index"] = (f"XDG_CACHE_HOME={q(str(WORK / 'indices' / 'scry-cache'))} "
                                      f"{q(SCRY)} --no-index --hidden{ci_flag_end} -- {p} {q(str(BIG))}")
            else:
                cmds["scry_index"] = (f"XDG_CACHE_HOME={q(str(WORK / 'indices' / 'scry-cache'))} "
                                      f"{q(SCRY)} --no-daemon --hidden{ci_flag_end} -- {p} {q(str(CORPUS))}")
                cmds["scry_scan"] = (f"XDG_CACHE_HOME={q(str(WORK / 'indices' / 'scry-cache'))} "
                                     f"{q(SCRY)} --no-index --hidden{ci_flag_end} -- {p} {q(str(CORPUS))}")
        if ZOEKT and zoekt_index and not bigfile:
            case_prefix = "case:yes " if not ci else ""
            cmds["zoekt"] = f"{q(ZOEKT)} -index_dir {q(str(WORK / 'indices' / 'zoekt'))} {q(case_prefix + pattern)}"
        if FCS and fcs_ok and not bigfile:
            fcs_ci = "-i" if ci else "-s"
            fcs_re = "-e" if regex else ""
            maxn = "100" if limit else "1000"
            cmds["fcs"] = (f"{q(FCS)} --config {q(str(fcs_config))} --color never --format vimgrep "
                           f"{fcs_ci} {fcs_re} -n {maxn} {p}")
        for k, v in list(cmds.items()):
            if v and limit and k != "fcs":
                cmds[k] = v + head
        return cmds

    for qname, pattern, ci, limit in [
        ("needle", "needle_4321", False, False),
        ("TODO_lim100", "TODO", False, True),
        ("regex_lim100", r"computeFunction\d+", False, True),
        ("nomatch", "zzz_nomatch_zzz", False, False),
        ("case_lim100", "todo", True, True),
    ]:
        for tname, cmd in grep_commands(pattern, ci, bigfile=False, limit=limit, regex=(qname == "regex_lim100")).items():
            if cmd:
                add("grep", qname, tname, cmd)
    for qname, pattern in [("BIGNEEDLE", "BIGNEEDLE"), ("big_nomatch", "zzz_nomatch_zzz")]:
        for tname, cmd in grep_commands(pattern, False, bigfile=True).items():
            if cmd:
                add("grep_big", qname, tname, cmd)

    def find_commands(kind):
        c = {}
        C = q(str(CORPUS))
        if kind == "ts_full":
            if FD: c["fd"] = f"{q(FD)} --glob --color=never --hidden -- '*.ts' {C}"
            if FDF: c["fdf"] = f"{q(FDF)} -H -g --nocolour '*.ts' {C}"
            if FF: c["ff"] = f"{q(FF)} --glob -H --gitignore '*.ts' {C}"
            if FFIND: c["ffind"] = f"{q(FFIND)} -g -H '*.ts' {C}"
            if PFIND: c["pfind"] = f"{q(PFIND)} -e ts {C}"
            if FSELECT: c["fselect"] = f"{q(FSELECT)} path from {C} gitignore where name =~ '\\.ts$'"
            if BFS: c["bfs"] = (f"{q(BFS)} {C} -name '*.ts' -not -path '*/node_modules/*' -not -path '*/dist/*' "
                                f"-not -path '*/build/*' -not -path '*/logs/*' -not -path '*/.cache/*' -not -path '*/.git/*'")
        elif kind == "ts_lim1000":
            if FD: c["fd"] = f"{q(FD)} --glob --color=never --hidden --max-results 1000 -- '*.ts' {C}"
            if FDF: c["fdf"] = f"{q(FDF)} -H -g --nocolour -n 1000 '*.ts' {C}"
            if FF: c["ff"] = f"{q(FF)} --glob -H --gitignore --limit 1000 '*.ts' {C}"
            if FFIND: c["ffind"] = f"{q(FFIND)} -g -H --limit 1000 '*.ts' {C}"
            if FSELECT: c["fselect"] = f"{q(FSELECT)} path from {C} gitignore where name =~ '\\.ts$' limit 1000"
            if BFS: c["bfs"] = (f"{q(BFS)} {C} -name '*.ts' -not -path '*/node_modules/*' -not -path '*/dist/*' "
                                f"-not -path '*/build/*' -not -path '*/logs/*' -not -path '*/.cache/*' -not -path '*/.git/*' | head -n 1000")
        elif kind == "target":
            if FD: c["fd"] = f"{q(FD)} --glob --color=never --hidden --full-path --max-results 1000 -- '**/src/module-012/**/*.ts' {C}"
            if FDF: c["fdf"] = f"{q(FDF)} -H -g -p --nocolour -n 1000 '*/src/module-012/*.ts' {C}"
            if FF: c["ff"] = f"{q(FF)} --glob --full-path -H --gitignore --limit 1000 'src/module-012/**' {C}"
            if FFIND: c["ffind"] = f"{q(FFIND)} -g -p -H --limit 1000 '**/src/module-012/**/*.ts' {C}"
            if FSELECT: c["fselect"] = f"{q(FSELECT)} path from {C} gitignore where path =~ '^src/module-012/.*\\.ts$' limit 1000"
            if BFS: c["bfs"] = f"{q(BFS)} {C} -path '*/src/module-012/*.ts'"
        elif kind == "nomatch":
            if FD: c["fd"] = f"{q(FD)} --glob --color=never --hidden --full-path --max-results 1000 -- '**/src/nope/**/*.ts' {C}"
            if FDF: c["fdf"] = f"{q(FDF)} -H -g -p --nocolour -n 1000 '*/src/nope/*.ts' {C}"
            if FF: c["ff"] = f"{q(FF)} --glob --full-path -H --gitignore --limit 1000 'src/nope/**' {C}"
            if FFIND: c["ffind"] = f"{q(FFIND)} -g -p -H --limit 1000 '**/src/nope/**/*.ts' {C}"
            if FSELECT: c["fselect"] = f"{q(FSELECT)} path from {C} gitignore where path =~ '^src/nope/.*\\.ts$' limit 1000"
            if BFS: c["bfs"] = f"{q(BFS)} {C} -path '*/src/nope/*.ts'"
        return c

    for kind in ["ts_full", "ts_lim1000", "target", "nomatch"]:
        for tname, cmd in find_commands(kind).items():
            add("find", kind, tname, cmd)

    if AST:
        add("ast", "export_const", "ast-grep",
            f"{q(AST)} run -p 'export const $A = $B' -l ts {q(str(CORPUS))}")
    return cases


def run_case(case, runs, warm):
    env = BASE_ENV.copy()
    cmd = case["cmd"]
    lines = None
    bytes_out = None
    rc = None
    err = None
    try:
        p = subprocess.run(cmd, shell=True, executable="/bin/bash", env=env,
                           stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=120)
        rc = p.returncode
        lines = p.stdout.count(b"\n")
        bytes_out = len(p.stdout)
    except Exception as e:
        err = str(e)
    if case["group"] == "ast":
        runs, warm = 3, 1
    times = []
    cpus = []
    timing_cmd = f"{cmd} > {q(str(STDOUT_TMP))}"
    for i in range(warm + runs):
        r0 = resource.getrusage(resource.RUSAGE_CHILDREN)
        t0 = time.perf_counter()
        try:
            subprocess.run(timing_cmd, shell=True, executable="/bin/bash", env=env,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=180)
            dt = time.perf_counter() - t0
            r1 = resource.getrusage(resource.RUSAGE_CHILDREN)
            cpu = (r1.ru_utime - r0.ru_utime) + (r1.ru_stime - r0.ru_stime)
            if i >= warm:
                times.append(dt)
                cpus.append(cpu)
        except Exception as e:
            err = str(e)
            break
    if not times:
        return {"group": case["group"], "name": case["name"], "tool": case["tool"],
                "cmd": cmd, "error": err, "rc": rc, "lines": lines}
    times.sort()
    cpus.sort()
    return {
        "group": case["group"], "name": case["name"], "tool": case["tool"],
        "cmd": cmd, "runs": runs,
        "median_ms": round(statistics.median(times) * 1000, 2),
        "min_ms": round(min(times) * 1000, 2),
        "mean_ms": round(statistics.mean(times) * 1000, 2),
        "p90_ms": round(times[int(0.9 * (len(times) - 1))] * 1000, 2),
        "cpu_median_ms": round(statistics.median(cpus) * 1000, 2),
        "cpu_min_ms": round(min(cpus) * 1000, 2),
        "rc": rc, "lines": lines, "bytes": bytes_out, "error": err,
    }


def read_status():
    rows = []
    if STATUS_FILE.exists():
        for line in STATUS_FILE.read_text(errors="ignore").splitlines():
            if not line.strip():
                continue
            parts = line.split("\t")
            while len(parts) < 4:
                parts.append("")
            rows.append({"name": parts[0], "status": parts[1], "version": parts[2], "note": parts[3]})
    return rows


def fmt_bytes(n):
    if n is None:
        return "—"
    if n >= 1024 ** 2:
        return f"{n / 1024 ** 2:.1f} Mo"
    if n >= 1024:
        return f"{n / 1024:.1f} Ko"
    return f"{n} o"


def fmt_ms(v):
    return "—" if v is None else f"{v:.2f}"


def make_table(res, group, name, tool_order=None):
    rows = [r for r in res if r["group"] == group and r["name"] == name]
    if tool_order:
        rows.sort(key=lambda r: (tool_order.index(r["tool"]) if r["tool"] in tool_order else 999, r["tool"]))
    else:
        def key(r):
            return (r.get("median_ms", 10**9) if r.get("median_ms") is not None else 10**9, r["tool"])
        rows.sort(key=key)
    lines = []
    lines.append(f"### `{group} / {name}`\n")
    lines.append("| outil | wall médiane (ms) | wall min (ms) | CPU médiane (ms) | CPU min (ms) | lignes | rc |")
    lines.append("|---|---:|---:|---:|---:|---:|---:|")
    for r in rows:
        if r.get("error"):
            lines.append(f"| {r['tool']} | ERREUR: {r['error']} | — | — | — | — | — |")
        else:
            lines.append(
                f"| {r['tool']} | {fmt_ms(r.get('median_ms'))} | {fmt_ms(r.get('min_ms'))} | "
                f"{fmt_ms(r.get('cpu_median_ms'))} | {fmt_ms(r.get('cpu_min_ms'))} | {r.get('lines')} | {r.get('rc')} |"
            )
    counts = {r.get("lines") for r in rows if r.get("lines") is not None and not r.get("error")}
    if len(counts) > 1:
        lines.append(f"\n⚠️ Nombres de lignes différents entre outils : {sorted(counts)}")
    lines.append("")
    return "\n".join(lines), rows


def top_summary(rows, n=3):
    good = [r for r in rows if not r.get("error") and r.get("median_ms") is not None]
    good.sort(key=lambda r: (r["median_ms"], r.get("cpu_median_ms", 10**9)))
    parts = []
    for r in good[:n]:
        parts.append(f"`{r['tool']}` {r['median_ms']:.2f} ms wall / {r.get('cpu_median_ms', 0):.2f} ms CPU")
    return " ; ".join(parts) if parts else "—"


def write_report(system, corpus, status_rows, results_index, results_fff, results_cli):
    out = []
    out.append("# Rapport de benchmark — alternatives grep/find\n")
    out.append(f"Généré le **{system['time_utc']}** par `scripts/bench-alternatives.sh`.\n")
    out.append("## Environnement\n")
    out.append("| champ | valeur |")
    out.append("|---|---|")
    out.append(f"| plateforme | `{system['uname']}` |")
    out.append(f"| CPU | {system.get('cpu_model') or '—'} ({system.get('cpu_count')} threads) |")
    out.append(f"| RAM | {system.get('mem_total') or '—'} |")
    out.append(f"| espace libre au démarrage | {system.get('disk_free_gb')} Go |")
    out.append(f"| loadavg début | {system.get('loadavg_start')} |")
    out.append(f"| loadavg fin | {system.get('loadavg_end')} |")
    out.append(f"| répertoire de travail | `{WORK}` |")
    for k, v in system.get("versions", {}).items():
        out.append(f"| {k} | {v or '—'} |")
    out.append("")

    out.append("## Corpus\n")
    out.append(f"- corpus : `{corpus['path']}`")
    out.append(f"- fichiers suivis (git) : **{corpus['tracked_files']}** ; fichiers hors `.git` : **{corpus['files_excl_git']}** ; taille : **{fmt_bytes(corpus['bytes'])}** ; commit : `{corpus['git_head']}`")
    out.append(f"- gros fichier : `{corpus['big_file']}` (**{fmt_bytes(corpus['big_bytes'])}**, {corpus['big_lines']} lignes)")
    out.append("- le corpus contient un dépôt git avec `.gitignore` (`node_modules/`, `dist/`, `build/`, `*.log`, `.cache/`) et des fichiers cachés ; `big.txt` contient des marqueurs `BIGNEEDLE`.")
    out.append("")

    out.append("## Méthodologie\n")
    out.append("- Chaque cas CLI : **2 warmups + " + str(RUNS) + " mesures**.")
    out.append("- `wall` = shell + démarrage du processus + travail ; `CPU` = user+sys de l'enfant (somme des threads).")
    out.append("- La sortie des commandes de timing est redirigée vers un fichier temporaire ordinaire, jamais `/dev/null` (pour éviter l'arrêt au premier match de `ugrep`/GNU grep).")
    out.append("- Les requêtes limitées à 100 résultats utilisent `| head -n 100` pour les grep CLI (et `-n 100` pour `fcs`).")
    out.append("- `supergrep` est un fork GNU grep : le motif regex `computeFunction\\d+` lui est passé en ERE équivalente `-E 'computeFunction[0-9]+'`.")
    out.append("- `scry` sur `big.txt` est mesuré avec `--no-index` (scan linéaire), ce fichier n'étant pas dans l'index du corpus.")
    out.append("- `fff` est mesuré **in-process** via `@ff-labs/fff-node` (pas de spawn CLI), séparément des temps CLI.")
    out.append("- Un outil absent/failed est simplement omis ou signalé. Les commandes exactes sont dans `results_cli.json`.")
    out.append("")

    out.append("## Builds et disponibilité\n")
    out.append("| projet | statut | version / binaire | note |")
    out.append("|---|---|---|---|")
    for row in status_rows:
        out.append(f"| {row['name']} | {row['status']} | {row['version']} | {row['note']} |")
    if not status_rows:
        out.append("| — | — | — | aucun statut enregistré |")
    out.append("")

    out.append("## Construction des index\n")
    out.append("| moteur | temps (ms) | taille | détail |")
    out.append("|---|---:|---:|---|")
    for key in ["fgr", "scry", "zoekt", "fcs"]:
        r = results_index.get(key)
        if not r:
            continue
        if r.get("error"):
            out.append(f"| {key} | — | — | ERREUR: {r['error']} |")
        else:
            detail = f"rc={r.get('rc')}"
            if key == "fcs":
                if r.get("internal_index_s") is not None:
                    detail += f", indexation interne {r['internal_index_s']} s"
                if r.get("rss_kb") is not None:
                    detail += f", serveur RSS {r['rss_kb']/1024:.1f} Mo"
            out.append(f"| {key} | {r.get('ms', '—')} | {fmt_bytes(r.get('bytes'))} | {detail} |")
    if "stages" in results_fff:
        st = results_fff["stages"]
        out.append(f"| fff (mémoire) | create {st.get('createMs')} + scan {st.get('waitForScanMs')} + indexReady {st.get('waitForIndexReadyMs')} | — | RSS {st.get('rssIndexReady', {}).get('rss', '?')} Mo après index |")
    out.append("")

    out.append("## Grep — corpus\n")
    for name in ["needle", "TODO_lim100", "regex_lim100", "nomatch", "case_lim100"]:
        table, rows = make_table(results_cli, "grep", name)
        out.append(table)
        out.append(f"**Top wall médian :** {top_summary(rows)}\n")

    out.append("## Grep — gros fichier (`big.txt`)\n")
    for name in ["BIGNEEDLE", "big_nomatch"]:
        table, rows = make_table(results_cli, "grep_big", name)
        out.append(table)
        out.append(f"**Top wall médian :** {top_summary(rows)}\n")

    out.append("## Find / glob — corpus\n")
    for name in ["ts_full", "ts_lim1000", "target", "nomatch"]:
        table, rows = make_table(results_cli, "find", name)
        out.append(table)
        out.append(f"**Top wall médian :** {top_summary(rows)}\n")

    if "error" in results_fff:
        out.append("## fff in-process\n")
        out.append(f"Non exécuté : {results_fff['error']}\n")
    else:
        out.append("## fff in-process\n")
        out.append("Mesures séparées (API Node, 5 warmups + 30 itérations, index chaud).\n")
        out.append("| requête | médiane (ms) | min (ms) | items | nextCursor |")
        out.append("|---|---:|---:|---:|---|")
        for k, v in results_fff.get("results", {}).items():
            out.append(f"| `{k}` | {v.get('median_ms')} | {v.get('min_ms')} | {v.get('items')} | {v.get('nextCursor')} |")
        st = results_fff.get("stages", {})
        out.append("")
        out.append(f"Stages : create {st.get('createMs')} ms, scan {st.get('waitForScanMs')} ms, indexReady {st.get('waitForIndexReadyMs')} ms. "
                   f"RSS : {st.get('rssCreate', {}).get('rss')} Mo → {st.get('rssIndexReady', {}).get('rss')} Mo après index → "
                   f"{st.get('rssAfterQueries', {}).get('rss')} Mo après requêtes → {st.get('rssAfterDestroy', {}).get('rss')} Mo après destroy.\n")

    out.append("## Recherche structurelle (ast-grep)\n")
    table, rows = make_table(results_cli, "ast", "export_const")
    out.append(table)

    out.append("## Lecture rapide\n")
    out.append("- Ce rapport privilégie `wall médiane` (machine supposée calme) et donne `CPU médiane` pour départager les outils multi-threadés ou vérifier l'efficacité réelle.")
    out.append("- `fff` est in-process : ses temps ne sont pas directement comparables aux temps CLI (pas de démarrage de processus), mais reflètent le coût réel dans le harness.")
    out.append("- Les index `fgr`/`scry`/`zoekt` et le serveur `fcs` sont mesurés à froid puis interrogés à chaud.")
    out.append("")

    out.append("## Fichiers de données\n")
    out.append(f"- `{WORK / 'results_cli.json'}` : résultats détaillés + commandes exactes")
    out.append(f"- `{WORK / 'results_index.json'}` : mesures d'index")
    out.append(f"- `{WORK / 'results_fff.json'}` : mesures fff in-process")
    out.append(f"- `{WORK / 'results_system.json'}` : environnement")
    out.append(f"- `{WORK / 'build_status.tsv'}` : statuts de build")
    out.append(f"- `{LOGS}` : logs de build et d'indexation")
    out.append("")

    REPORT.parent.mkdir(parents=True, exist_ok=True)
    REPORT.write_text("\n".join(out))


def main():
    server_proc = None
    try:
        print("[runner] collecte système/corpus...", flush=True)
        system = collect_system()
        corpus = collect_corpus()
        print("[runner] construction des index...", flush=True)
        results_index, server_proc, fcs_config = measure_indexes()
        for k, v in results_index.items():
            print(f"  index {k}: {v}", flush=True)
        print("[runner] benchmark fff in-process...", flush=True)
        results_fff = measure_fff()
        if "error" in results_fff:
            print(f"  fff: {results_fff['error']}", flush=True)
        else:
            print("  fff: OK", flush=True)
        fcs_ready = bool(results_index.get("fcs") and "error" not in results_index["fcs"])
        cases = build_cases(fcs_ready, fcs_config)
        print(f"[runner] {len(cases)} cas CLI à mesurer...", flush=True)
        results = []
        for i, case in enumerate(cases):
            r = run_case(case, RUNS, WARM)
            results.append(r)
            key = f"{case['group']}/{case['name']}/{case['tool']}"
            if r.get("error"):
                print(f"  [{i+1}/{len(cases)}] {key}: ERREUR {r['error']}", flush=True)
            else:
                print(f"  [{i+1}/{len(cases)}] {key}: wall={r['median_ms']}/{r['min_ms']} ms cpu={r['cpu_median_ms']} ms lines={r['lines']}", flush=True)
        system["loadavg_end"] = list(os.getloadavg()) if hasattr(os, "getloadavg") else []
        (WORK / "results_system.json").write_text(json.dumps(system, indent=2))
        (WORK / "results_index.json").write_text(json.dumps(results_index, indent=2))
        (WORK / "results_fff.json").write_text(json.dumps(results_fff, indent=2))
        (WORK / "results_cli.json").write_text(json.dumps(results, indent=2))
        write_report(system, corpus, read_status(), results_index, results_fff, results)
        print(f"[runner] rapport écrit: {REPORT}", flush=True)
    finally:
        if server_proc is not None and server_proc.poll() is None:
            server_proc.terminate()
            try:
                server_proc.wait(timeout=5)
            except Exception:
                server_proc.kill()


if __name__ == "__main__":
    main()
PY
python3 "$WORK/bench_runner.py"
