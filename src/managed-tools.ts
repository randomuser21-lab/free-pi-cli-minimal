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
import { delimiter, join, resolve } from "node:path";
import { getFreePiAgentDir } from "./paths";

export const MANAGED_TOOLS = [
  { name: "fd", candidates: ["fd", "fdfind"] },
  { name: "rg", candidates: ["rg"] },
  { name: "rtk", candidates: ["rtk"] },
] as const;
export type ManagedToolName = (typeof MANAGED_TOOLS)[number]["name"];

export interface ManagedToolsOptions {
  envPath?: string;
  platform?: NodeJS.Platform;
}

function executableExtensions(platform: NodeJS.Platform): string[] {
  return platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
}

/** First executable file matching one of `candidates` on PATH, without spawning a process. */
export function findExecutableOnPath(
  candidates: readonly string[],
  envPath: string | undefined,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (!envPath) return undefined;
  const separator = platform === "win32" ? ";" : delimiter;
  const ext = executableExtensions(platform);
  for (const rawDir of envPath.split(separator)) {
    const dir = rawDir.trim().replace(/^"|"$/g, "");
    if (!dir) continue;
    for (const candidate of candidates) {
      for (const suffix of ext) {
        const full = resolve(dir, candidate + suffix);
        try {
          accessSync(full, constants.X_OK);
          if (!statSync(full).isFile()) continue;
          return full;
        } catch {
          // not here / not executable
        }
      }
    }
  }
  return undefined;
}

/** Resolve the managed binary (agent bin first, then system PATH) without spawning anything. */
export function resolveManagedToolPath(
  name: ManagedToolName,
  opts: { agentDir?: string; envPath?: string; platform?: NodeJS.Platform } = {},
): string | undefined {
  const platform = opts.platform ?? process.platform;
  const agentDir = opts.agentDir ?? process.env.PI_CODING_AGENT_DIR ?? getFreePiAgentDir();
  const binaryName = name + (platform === "win32" ? ".exe" : "");
  const local = join(agentDir, "bin", binaryName);
  try {
    accessSync(local, constants.X_OK);
    if (statSync(local).isFile()) return local;
  } catch {
    // fall through to PATH
  }
  const tool = MANAGED_TOOLS.find((t) => t.name === name)!;
  return findExecutableOnPath(tool.candidates, opts.envPath ?? process.env.PATH, platform);
}

/**
 * Make `rg` and `fd` available in `<agentDir>/bin` when they exist on PATH.
 * Best-effort: never downloads, never throws, and keeps an existing local binary.
 * Returns the tool names that were linked/copied.
 */
export function ensureManagedToolsBinaries(agentDir: string, opts: ManagedToolsOptions = {}): string[] {
  const platform = opts.platform ?? process.platform;
  const envPath = opts.envPath ?? process.env.PATH;
  const binDir = join(agentDir, "bin");
  const linked: string[] = [];
  try {
    mkdirSync(binDir, { recursive: true });
  } catch {
    return linked;
  }
  for (const tool of MANAGED_TOOLS) {
    const binaryName = tool.name + (platform === "win32" ? ".exe" : "");
    const dest = join(binDir, binaryName);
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
      const system = findExecutableOnPath(tool.candidates, envPath, platform);
      if (!system) continue;
      try {
        symlinkSync(system, dest, platform === "win32" ? "file" : undefined);
      } catch {
        // Windows without symlink privilege (or a filesystem without links): copy instead.
        copyFileSync(system, dest);
        if (platform !== "win32") chmodSync(dest, 0o755);
      }
      linked.push(tool.name);
    } catch {
      // best effort: pi still has its own PATH/download fallback
    }
  }
  return linked;
}
