// Hybrid resident-search backend: fff (Rust index, SIMD content search) for the
// cases where its warm index beats spawning rg/fd, with an async, non-blocking
// setup so the first call falls back and later calls use the ready index.
//
// - Only at the root of a git repository (a `.git` dir/file directly in the search
//   root) with no `.rgignore`/`.ignore` on the path: fff skips parent .gitignore rules
//   from a subfolder, ignores .rgignore, and omits hidden files/node_modules outside git.
// - grep: no context, no glob filter, case-sensitive, search root == cwd, and no
//   whitespace in the pattern (fff treats spaces/type: tokens as filesystem filters).
// - find: path-bearing glob patterns only (broad patterns stay on fd).
//
// Everything here returns undefined to mean "use the normal rg/fd fallback".
// The native module is imported lazily so a session that never searches pays nothing.
import { spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DEFAULT_MAX_BYTES, formatSize, truncateHead } from "@earendil-works/pi-coding-agent";
import type { FileFinder } from "@ff-labs/fff-node";
import type { FastGrepContext, FastGrepParams, FastGrepResult } from "./fast-grep";
import { resolveManagedToolPath } from "./managed-tools";
import { resolveLikePi } from "./tool-guard";
import { withoutTruncationContent } from "./truncation-details";

const DEFAULT_GREP_LIMIT = 100;
const DEFAULT_FIND_LIMIT = 1000;
const GREP_MAX_LINE_LENGTH = 500; // matches pi-coding-agent 1.2.0 truncate.js
const SCAN_TIMEOUT_MS = 30_000;
const MAX_INDEXED_FILE_SIZE = 1024 * 1024 * 1024;
const FFF_LINE_MAX_BYTES = 512;

export interface FastFindParams {
  pattern: string;
  path?: string;
  limit?: number;
}

interface FastFindContext {
  cwd?: string;
}

interface FastFindResult {
  content: Array<{ type: "text"; text: string }>;
  details?: Record<string, unknown>;
}

type FffModule = typeof import("@ff-labs/fff-node");

interface FinderState {
  basePath: string;
  finder: FileFinder | null;
  ready: boolean;
  failed: boolean;
  readyPromise: Promise<boolean>;
}

let modulePromise: Promise<FffModule | null> | null = null;
let current: FinderState | null = null;

/** Whether the fff backend is enabled (FREEPI_FFF=0/false/no/off opts out). */
export function fffEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const flag = env.FREEPI_FFF?.trim().toLowerCase();
  return !(flag === "0" || flag === "false" || flag === "no" || flag === "off");
}

function truncateLine(line: string): { text: string; wasTruncated: boolean } {
  const byteTruncated = Buffer.byteLength(line, "utf8") >= FFF_LINE_MAX_BYTES;
  if (line.length <= GREP_MAX_LINE_LENGTH) {
    return byteTruncated ? { text: `${line}... [truncated]`, wasTruncated: true } : { text: line, wasTruncated: false };
  }
  return { text: `${line.slice(0, GREP_MAX_LINE_LENGTH)}... [truncated]`, wasTruncated: true };
}

function destroyFinder(state: FinderState | null): void {
  if (!state) return;
  const finder = state.finder;
  state.finder = null;
  state.ready = false;
  try {
    finder?.destroy();
  } catch {
    // best effort cleanup
  }
}

/** Point fff at the native library bundled in the installed runtime, not the build tree. */
function ensureFffNativeLib(): void {
  if (process.env.FFF_C_LIB) return;
  const runtimeDir = process.env.PI_PACKAGE_DIR;
  if (!runtimeDir) return;
  const dirs = [runtimeDir, join(runtimeDir, "fff-native")];
  const names =
    process.platform === "darwin" ? ["libfff_c.dylib", "fff_c.dll"] : ["libfff_c.so", "libfff_c.dll", "fff_c.dll"];
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = join(dir, name);
      if (existsSync(candidate)) {
        process.env.FFF_C_LIB = candidate;
        return;
      }
    }
  }
}

async function loadModule(): Promise<FffModule | null> {
  if (!modulePromise) {
    ensureFffNativeLib();
    modulePromise = import("@ff-labs/fff-node").catch(() => null);
  }
  return modulePromise;
}

/** Whether fff's file selection can be trusted for this search root. */
function fffRootSupported(basePath: string): boolean {
  const root = resolve(basePath);
  if (!existsSync(join(root, ".git"))) return false;
  let dir = root;
  for (;;) {
    if (existsSync(join(dir, ".rgignore")) || existsSync(join(dir, ".ignore"))) return false;
    const parent = dirname(dir);
    if (parent === dir) return true;
    dir = parent;
  }
}

function startFinder(basePath: string): FinderState {
  const state: FinderState = {
    basePath,
    finder: null,
    ready: false,
    failed: false,
    readyPromise: Promise.resolve(false),
  };
  current = state;
  if (!fffEnabled()) {
    state.failed = true;
    return state;
  }
  state.readyPromise = (async () => {
    const mod = await loadModule();
    if (!mod || current !== state) {
      state.failed = true;
      return false;
    }
    let created: ReturnType<FffModule["FileFinder"]["create"]>;
    try {
      created = mod.FileFinder.create({ basePath });
    } catch {
      state.failed = true;
      return false;
    }
    if (!created.ok) {
      state.failed = true;
      return false;
    }
    const finder = created.value;
    if (current !== state) {
      try {
        finder.destroy();
      } catch {}
      return false;
    }
    state.finder = finder;
    try {
      const scan = await finder.waitForScan(SCAN_TIMEOUT_MS);
      if (!scan.ok || !scan.value) {
        if (current === state) state.failed = true;
        destroyFinder(state);
        return false;
      }
      try {
        await finder.waitForIndexReady();
      } catch {
        // Scan completed; index warmup is an optimization, keep the finder usable.
      }
      if (current !== state) {
        try {
          finder.destroy();
        } catch {}
        return false;
      }
      state.ready = true;
      return true;
    } catch {
      if (current === state) state.failed = true;
      destroyFinder(state);
      return false;
    }
  })();
  return state;
}

/** Non-blocking: starts indexing on the first call, returns null until the index is ready. */
function getReadyFinder(basePath: string): FileFinder | null {
  if (!fffEnabled() || !fffRootSupported(basePath)) return null;
  if (!current || current.basePath !== basePath) {
    destroyFinder(current);
    current = null;
    startFinder(basePath);
    return null;
  }
  if (current.failed) return null;
  return current.ready && current.finder ? current.finder : null;
}

/** Test/helper seam: start indexing and wait until the finder is ready. */
export async function warmFff(basePath: string): Promise<boolean> {
  const resolved = resolve(basePath);
  if (!fffEnabled() || !fffRootSupported(resolved)) return false;
  let state = current && current.basePath === resolved ? current : null;
  if (!state) {
    destroyFinder(current);
    current = null;
    state = startFinder(resolved);
  }
  return state.readyPromise;
}

/** Destroy the active finder and clear cached module state (used between tests). */
export function resetFffForTests(): void {
  destroyFinder(current);
  current = null;
  modulePromise = null;
}

/** True when rg finds a match in a hidden file or under a hidden directory (fff does not index those). */
function hiddenMatches(
  rgPath: string,
  pattern: string,
  searchPath: string,
  params: FastGrepParams,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  // Skip VCS internals: they are not search results the user expects, and scanning a large
  // `.git` directory on every grep would dominate the fast-path latency.
  const args = [
    "--hidden",
    "--quiet",
    "--glob",
    ".*",
    "--glob",
    "**/.*/**",
    "--glob",
    "!**/.git/**",
    "--glob",
    "!**/.hg/**",
    "--glob",
    "!**/.svn/**",
    "--glob",
    "!**/.jj/**",
  ];
  if (params.ignoreCase) args.push("--ignore-case");
  if (params.literal) args.push("--fixed-strings");
  args.push("--", pattern, searchPath);
  return new Promise((resolve) => {
    let settled = false;
    const done = (value: boolean) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(rgPath, args, { stdio: ["ignore", "ignore", "ignore"] });
    } catch {
      done(true);
      return;
    }
    const onAbort = () => {
      child.kill();
      done(false);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    child.on("error", () => done(true));
    child.on("close", (code) => {
      signal?.removeEventListener("abort", onAbort);
      // 0 = a hidden match exists: fall back to full rg. 1 = none: fff result is complete.
      // Any other code means rg failed; stay conservative and fall back.
      done(code === 0 || (code !== 1 && code !== null));
    });
  });
}

function canUseFffGrep(params: FastGrepParams): boolean {
  if (params.context && params.context > 0) return false;
  if (params.glob) return false;
  if (params.ignoreCase) return false;
  // fff parses whitespace-separated tokens and `type:` filters, so any whitespace or
  // constraint-looking query stays on ripgrep to keep the exact search semantics.
  if (!params.pattern || /\s/.test(params.pattern) || /\btype:/.test(params.pattern)) return false;
  return true;
}

export async function fffGrep(
  cwd: string,
  params: FastGrepParams,
  signal: AbortSignal | undefined,
  ctx: FastGrepContext | undefined,
): Promise<FastGrepResult | undefined> {
  if (signal?.aborted) throw new Error("Operation aborted");
  if (!fffEnabled() || !canUseFffGrep(params)) return undefined;
  const basePath = resolve(ctx?.cwd || cwd);
  const searchPath = resolveLikePi(params.path || ".", ctx?.cwd || cwd);
  if (searchPath !== basePath) return undefined;
  try {
    if (!statSync(searchPath).isDirectory()) return undefined;
  } catch {
    return undefined;
  }
  const finder = getReadyFinder(basePath);
  if (!finder) return undefined;

  const effectiveLimit = Math.max(1, params.limit ?? DEFAULT_GREP_LIMIT);
  let result: ReturnType<FileFinder["grep"]>;
  try {
    result = finder.grep(params.pattern, {
      mode: params.literal ? "plain" : "regex",
      pageSize: effectiveLimit,
      maxMatchesPerFile: Math.max(effectiveLimit, 200),
      maxFileSize: MAX_INDEXED_FILE_SIZE,
      smartCase: false,
    });
  } catch {
    return undefined;
  }
  if (signal?.aborted) throw new Error("Operation aborted");
  if (!result.ok || result.value.regexFallbackError) return undefined;

  const rawItems = result.value.items;
  const matchLimitReached = rawItems.length >= effectiveLimit || result.value.nextCursor !== null;
  const selected = rawItems.slice(0, effectiveLimit);
  if (selected.length === 0) {
    // The fast index skips files larger than 10 MiB, UTF-16 files and very recent writes;
    // let ripgrep confirm an empty result instead of reporting a false "No matches found".
    // Checked before the hidden-file probe so an empty search pays no extra rg spawn.
    return undefined;
  }

  // fff never indexes dotfiles or hidden directories. If rg sees a hidden match, fall back to
  // the normal grep path so the result is not silently incomplete (and deterministic).
  const rgPath = resolveManagedToolPath("rg");
  if (!rgPath) return undefined;
  if (await hiddenMatches(rgPath, params.pattern, searchPath, params, signal)) return undefined;
  if (signal?.aborted) throw new Error("Operation aborted");
  let linesTruncated = false;
  const outputLines: string[] = [];
  for (const item of selected) {
    const rel = item.relativePath.replace(/\\/g, "/");
    const sanitized = (item.lineContent ?? "").replace(/\r/g, "");
    const { text, wasTruncated } = truncateLine(sanitized);
    if (wasTruncated) linesTruncated = true;
    outputLines.push(`${rel}:${item.lineNumber}: ${text}`);
  }
  const rawOutput = outputLines.join("\n");
  const truncation = truncateHead(rawOutput, { maxLines: Number.MAX_SAFE_INTEGER });
  let output = truncation.content;
  const details: Record<string, unknown> = {};
  const notices: string[] = [];
  if (matchLimitReached) {
    notices.push(
      `${effectiveLimit} matches limit reached. Use limit=${effectiveLimit * 2} for more, or refine pattern`,
    );
    details.matchLimitReached = effectiveLimit;
  }
  if (truncation.truncated) {
    notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`);
    details.truncation = withoutTruncationContent(truncation);
  }
  if (linesTruncated) {
    notices.push(`Some lines truncated to ${GREP_MAX_LINE_LENGTH} chars. Use read tool to see full lines`);
    details.linesTruncated = true;
  }
  notices.push(
    "Fast index used: files larger than 10 MiB and UTF-16 files were not searched; use bash with rg for those",
  );
  if (notices.length > 0) output += `\n\n[${notices.join(". ")}]`;
  return {
    content: [{ type: "text", text: output }],
    details: Object.keys(details).length > 0 ? details : undefined,
  };
}

export async function fffGlob(
  cwd: string,
  params: FastFindParams,
  signal: AbortSignal | undefined,
  ctx: FastFindContext | undefined,
): Promise<FastFindResult | undefined> {
  if (signal?.aborted) throw new Error("Operation aborted");
  if (!fffEnabled()) return undefined;
  let pattern = params.pattern;
  if (!pattern) return undefined;
  if (pattern.startsWith("./")) pattern = pattern.slice(2);
  // Narrow path globs (literal first directory segment) are where the warm index wins;
  // broad basename/leading-wildcard globs are faster on fd.
  if (!pattern.includes("/") || pattern.startsWith("/") || pattern.startsWith("~") || pattern.includes("\\")) {
    return undefined;
  }
  const segments = pattern.split("/");
  const firstSegment = segments[0] ?? "";
  if (!firstSegment || /[*?[\]{}]/.test(firstSegment)) return undefined;
  // fff's glob is case-sensitive and does not expand `dir/*` to subdirectories like fd does.
  // Only use it for explicitly cased file globs (uppercase present, not a bare directory wildcard);
  // everything else goes through fd's smart-case semantics.
  const lastSegment = segments.at(-1) ?? "";
  if (!/[A-Z]/.test(pattern) || !lastSegment || ["*", "**"].includes(lastSegment)) return undefined;
  // fff omits hidden files/directories from its index; let fd handle hidden globs.
  if (segments.some((segment) => segment.startsWith("."))) return undefined;
  const basePath = resolve(ctx?.cwd || cwd);
  const searchPath = resolveLikePi(params.path || ".", ctx?.cwd || cwd);
  if (searchPath !== basePath) return undefined;
  try {
    if (!statSync(searchPath).isDirectory()) return undefined;
  } catch {
    return undefined;
  }
  const finder = getReadyFinder(basePath);
  if (!finder) return undefined;

  const effectiveLimit = Math.max(1, params.limit ?? DEFAULT_FIND_LIMIT);
  let effectivePattern = pattern;
  if (!pattern.startsWith("**/") && pattern !== "**") effectivePattern = `**/${pattern}`;
  let result: ReturnType<FileFinder["glob"]>;
  try {
    result = finder.glob(effectivePattern, { pageSize: effectiveLimit });
  } catch {
    return undefined;
  }
  if (signal?.aborted) throw new Error("Operation aborted");
  if (!result.ok) return undefined;

  const items = result.value.items;
  if (items.length === 0) {
    // Fall back to fd: the index can lag a fresh write or skip ignored/edge-case entries.
    return undefined;
  }
  const relativized = items.map((item) => item.relativePath.replace(/\\/g, "/"));
  const resultLimitReached = relativized.length >= effectiveLimit;
  const rawOutput = relativized.join("\n");
  const truncation = truncateHead(rawOutput, { maxLines: Number.MAX_SAFE_INTEGER });
  let output = truncation.content;
  const details: Record<string, unknown> = {};
  const notices: string[] = [];
  if (resultLimitReached) {
    notices.push(
      `${effectiveLimit} results limit reached. Use limit=${effectiveLimit * 2} for more, or refine pattern`,
    );
    details.resultLimitReached = effectiveLimit;
  }
  if (truncation.truncated) {
    notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`);
    details.truncation = withoutTruncationContent(truncation);
  }
  if (notices.length > 0) output += `\n\n[${notices.join(". ")}]`;
  return {
    content: [{ type: "text", text: output }],
    details: Object.keys(details).length > 0 ? details : undefined,
  };
}
