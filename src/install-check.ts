// Startup SDK & OpenAI package integrity preflight (issues #2770, #2240, #1957).
// Runs in index.ts AFTER --version / --help fast path and BEFORE loading ./main,
// using only node:fs / node:path / node:url so it never pulls undici or the SDK
// into memory during the check itself. Catches partial/corrupted or interrupted
// installs (e.g. missing openai/index.mjs or openai/internal/auth/*) before the
// user hits an opaque ERR_MODULE_NOT_FOUND stack trace.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { brokenInstallMessage } from "./update-message";

export interface InstallCheckDeps {
  entryDir?: string;
  exists?: (path: string) => boolean;
  readFile?: (path: string) => string;
  realpath?: (path: string) => string;
}

function findPackageDir(
  startDirs: readonly string[],
  pkgName: string,
  exists: (path: string) => boolean,
): string | undefined {
  const parts = pkgName.split("/");
  const visited = new Set<string>();
  for (const start of startDirs) {
    let dir = resolve(start);
    for (;;) {
      if (!visited.has(dir)) {
        visited.add(dir);
        const candidate = join(dir, "node_modules", ...parts);
        if (exists(join(candidate, "package.json"))) return candidate;
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return undefined;
}

const RELATIVE_IMPORT_RE = /(?:from|import)\s+["'](\.[^"']+)["']/g;

function extractRelativeImports(source: string): string[] {
  const out: string[] = [];
  RELATIVE_IMPORT_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = RELATIVE_IMPORT_RE.exec(source)) !== null) {
    if (m[1]) out.push(m[1]);
  }
  return out;
}

function resolveRealDirs(dir: string, realpath: (p: string) => string): string[] {
  const dirs = [dir];
  try {
    const real = realpath(dir);
    if (real && real !== dir) dirs.push(real);
  } catch {}
  return dirs;
}

/**
 * Checks that the externalized @earendil-works/pi-* packages and the openai
 * SDK entrypoints (including internal/auth modules) exist on disk. Returns the
 * first missing item description (e.g. `missing openai/index.mjs`), or `null`
 * when the installation is intact.
 */
export function findBrokenSdkEntry(deps: InstallCheckDeps = {}): string | null {
  const exists = deps.exists ?? existsSync;
  const readFile = deps.readFile ?? ((p: string) => readFileSync(p, "utf8"));
  const realpath = deps.realpath ?? ((p: string) => realpathSync(p));
  const startDir = deps.entryDir ?? dirname(fileURLToPath(import.meta.url));
  const startDirs = resolveRealDirs(startDir, realpath);

  const requiredPackages: Array<{ name: string; files: string[] }> = [
    { name: "@earendil-works/pi-coding-agent", files: ["package.json", "dist/index.js"] },
    { name: "@earendil-works/pi-tui", files: ["package.json", "dist/index.js"] },
    {
      name: "@earendil-works/pi-ai",
      files: ["package.json", "dist/index.js", "dist/api/openai-completions.js", "dist/api/openai-responses.js"],
    },
  ];

  let piAiDir: string | undefined;
  for (const pkg of requiredPackages) {
    const dir = findPackageDir(startDirs, pkg.name, exists);
    if (!dir) return `missing package ${pkg.name}`;
    for (const rel of pkg.files) {
      if (!exists(join(dir, ...rel.split("/")))) return `missing ${pkg.name}/${rel}`;
    }
    if (pkg.name === "@earendil-works/pi-ai") piAiDir = dir;
  }

  if (!piAiDir) return "missing package @earendil-works/pi-ai";
  const openaiDir = findPackageDir(resolveRealDirs(piAiDir, realpath), "openai", exists);
  if (!openaiDir) return "missing package openai";

  if (!exists(join(openaiDir, "index.mjs"))) return "missing openai/index.mjs";
  if (!exists(join(openaiDir, "client.mjs"))) return "missing openai/client.mjs";

  try {
    const indexSrc = readFile(join(openaiDir, "index.mjs"));
    for (const rel of extractRelativeImports(indexSrc)) {
      const clean = rel.replace(/^\.\//, "");
      if (!exists(join(openaiDir, ...clean.split("/")))) {
        return `missing openai/${clean}`;
      }
    }
  } catch {
    return "unreadable openai/index.mjs";
  }

  try {
    const clientSrc = readFile(join(openaiDir, "client.mjs"));
    for (const rel of extractRelativeImports(clientSrc)) {
      const clean = rel.replace(/^\.\//, "");
      if (!clean.startsWith("internal/auth/") && !clean.startsWith("auth/")) continue;
      if (!exists(join(openaiDir, ...clean.split("/")))) {
        return `missing openai/${clean}`;
      }
    }
  } catch {
    return "unreadable openai/client.mjs";
  }

  return null;
}

/** Formats an actionable, copy-pasteable reinstall message for a broken install. */
export function formatBrokenInstallError(detail: string): string {
  return brokenInstallMessage(detail);
}

/**
 * Verifies runtime assets shipped next to PI_PACKAGE_DIR (used by both compiled binaries and the
 * bundled Node dist). Missing pieces otherwise fail only at the first codemode script.
 */
export function findMissingRuntimeAssets(
  packageDir: string | undefined,
  deps: Pick<InstallCheckDeps, "exists"> = {},
): string | null {
  if (!packageDir) return "missing PI_PACKAGE_DIR for runtime assets";
  const exists = deps.exists ?? existsSync;
  for (const name of ["quickjs.wasm", "codemode-worker.js"]) {
    if (!exists(join(packageDir, name))) return `missing runtime asset ${name} under ${packageDir}`;
  }
  return null;
}

/**
 * Verifies externalized SDK & openai entrypoints. Returns a formatted recovery
 * message if broken, or `null` if everything required is present on disk.
 */
export function verifySdkInstall(deps: InstallCheckDeps = {}): string | null {
  const problem = findBrokenSdkEntry(deps);
  if (!problem) return null;
  return formatBrokenInstallError(problem);
}

/**
 * Extracts a short missing-module detail when `import("./main")` fails with
 * ERR_MODULE_NOT_FOUND / MODULE_NOT_FOUND, or returns `null` for unrelated errors.
 */
export function missingModuleDetail(err: unknown): string | null {
  if (!err || typeof err !== "object") return null;
  const code = (err as { code?: unknown }).code;
  const msg = (err as { message?: unknown }).message;
  if (typeof msg !== "string") return null;
  const isModuleMissing =
    code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND" || /Cannot find (?:module|package) ['"]/.test(msg);
  if (!isModuleMissing) return null;
  const match = /Cannot find (?:module|package) ['"]([^'"]+)['"]/.exec(msg);
  if (!match?.[1]) return "missing dependency";
  const raw = match[1];
  const nm = raw.lastIndexOf("/node_modules/");
  const short = nm >= 0 ? raw.slice(nm + "/node_modules/".length) : raw;
  return `missing ${short}`;
}
