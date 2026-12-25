// Managed commands pi finds in `<agentDir>/bin` (ripgrep for grep, fd for find).
// pi's tools-manager caches its TOOLS_DIR at import time, so the CLI must point
// PI_CODING_AGENT_DIR at free-pi's agent dir before the SDK is first imported.
// This helper links an already-installed system rg/fd into that bin directory
// once, so every grep/find call hits existsSync(localPath) instead of spawning
// `rg --version` / `fd --version` on PATH (spawnSync cost ~6 ms per call).
import {
  accessSync,
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  statSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { delimiter, isAbsolute, join, resolve, sep } from "node:path";
import { getFreePiAgentDir } from "./paths";

const MANAGED_TOOLS = [
  { name: "fd", candidates: ["fd", "fdfind"] },
  { name: "rg", candidates: ["rg"] },
  { name: "rtk", candidates: ["rtk"] },
] as const;
type ManagedToolName = (typeof MANAGED_TOOLS)[number]["name"];

interface ManagedToolsOptions {
  envPath?: string;
}

/** First executable file matching one of `candidates` on PATH, without spawning a process. */
export function findExecutableOnPath(candidates: readonly string[], envPath: string | undefined): string | undefined {
  if (!envPath) return undefined;
  const cwd = resolve(process.cwd());
  for (const rawDir of envPath.split(delimiter)) {
    const dir = rawDir.trim().replace(/^"|"$/g, "");
    if (!dir || !isAbsolute(dir)) continue;
    const absDir = resolve(dir);
    // Never adopt a binary from the current project's tree (node_modules/.bin, ., ...): it would be linked
    // permanently and reused in every future session from another folder.
    if (absDir === cwd || absDir.startsWith(cwd + sep)) continue;
    for (const candidate of candidates) {
      const full = resolve(dir, candidate);
      try {
        accessSync(full, constants.X_OK);
        if (!statSync(full).isFile()) continue;
        return full;
      } catch {
        // not here / not executable
      }
    }
  }
  return undefined;
}

/** Resolve the managed binary (agent bin first, then system PATH) without spawning anything. */
export function resolveManagedToolPath(
  name: ManagedToolName,
  opts: { agentDir?: string; envPath?: string } = {},
): string | undefined {
  const agentDir = opts.agentDir ?? process.env.PI_CODING_AGENT_DIR ?? getFreePiAgentDir();
  const local = join(agentDir, "bin", name);
  try {
    accessSync(local, constants.X_OK);
    if (statSync(local).isFile()) return local;
  } catch {
    // fall through to PATH
  }
  const tool = MANAGED_TOOLS.find((t) => t.name === name)!;
  return findExecutableOnPath(tool.candidates, opts.envPath ?? process.env.PATH);
}

/**
 * Make `rg` and `fd` available in `<agentDir>/bin` when they exist on PATH.
 * Best-effort: never downloads, never throws, and keeps an existing local binary.
 * Returns the tool names that were linked/copied.
 */
export function ensureManagedToolsBinaries(agentDir: string, opts: ManagedToolsOptions = {}): string[] {
  const envPath = opts.envPath ?? process.env.PATH;
  const binDir = join(agentDir, "bin");
  const linked: string[] = [];
  try {
    mkdirSync(binDir, { recursive: true });
  } catch {
    return linked;
  }
  for (const tool of MANAGED_TOOLS) {
    const dest = join(binDir, tool.name);
    try {
      // existsSync also follows symlinks: a broken link is replaced below.
      if (existsSync(dest)) continue;
      try {
        lstatSync(dest);
        // Broken symlink or stale entry: remove it before relinking.
        unlinkSync(dest);
      } catch {
        // no existing entry
      }
      const system = findExecutableOnPath(tool.candidates, envPath);
      if (!system) continue;
      try {
        symlinkSync(system, dest);
      } catch (err) {
        // Another process may have linked it first; never copy through its symlink.
        if ((err as { code?: string }).code === "EEXIST" || existsSync(dest)) continue;
        // COPYFILE_EXCL refuses to write through a symlink that won the race between the checks above.
        copyFileSync(system, dest, constants.COPYFILE_EXCL);
        chmodSync(dest, 0o755);
      }
      linked.push(tool.name);
    } catch {
      // best effort: pi still has its own PATH/download fallback
    }
  }
  return linked;
}
