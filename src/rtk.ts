// RTK (https://github.com/rtk-ai/rtk) command rewriting for the bash tool.
// RTK filters common dev commands (git status, test runners, builds, diffs, ...)
// before their output reaches the model. All rewrite decisions live in
// `rtk rewrite`; this extension fails open and never blocks a command.
import { spawn } from "node:child_process";
import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import { resolveManagedToolPath } from "./managed-tools";

const DEFAULT_TIMEOUT_MS = 2_000;
const MAX_REWRITE_OUTPUT = 128 * 1024;
const MAX_CACHE_ENTRIES = 200;
const rewriteCache = new Map<string, string | null>();

interface RtkRewriteOptions {
  rtkPath: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  cache?: Map<string, string | null>;
}

/** True when the command contains an unquoted shell output redirect (`>`, `>>`, `2>`, `&>`, `>|`). */
function hasOutputRedirect(command: string): boolean {
  let quote: "'" | '"' | undefined;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote === "'") {
      if (ch === "'") quote = undefined;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\") i++;
      else if (ch === '"') quote = undefined;
      continue;
    }
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === ">") {
      let j = i + 1;
      if (command[j] === ">") j++;
      // `>|` is the clobber operator; treat like a plain redirect.
      if (command[j] === "|") j++;
      while (j < command.length && /[ \t]/.test(command[j]!)) j++;
      // fd duplication (`2>&1`, `>&2`) does not write a file.
      if (command[j] === "&" && /[0-9-]/.test(command[j + 1] ?? "")) {
        i = j + 1;
        while (i + 1 < command.length && /[0-9]/.test(command[i + 1]!)) i++;
        continue;
      }
      if (command[j] === "&") j++;
      let target = "";
      while (j < command.length && !/[\s;|&<>()]/.test(command[j]!)) target += command[j++];
      // `/dev/null` (and the std streams) cannot leak output to disk.
      if (target === "/dev/null" || target === "/dev/stderr" || target === "/dev/stdout" || target === "-") {
        i = j - 1;
        continue;
      }
      return true;
    }
  }
  return false;
}

function envDisabled(env: NodeJS.ProcessEnv): boolean {
  if (env.RTK_DISABLED === "1") return true;
  const flag = env.FREEPI_RTK?.trim().toLowerCase();
  return flag === "0" || flag === "false" || flag === "no" || flag === "off";
}

/** Whether RTK rewriting is enabled by the environment (default: enabled). */
export function rtkEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return !envDisabled(env);
}

export function clearRtkRewriteCache(): void {
  rewriteCache.clear();
}

function cacheSet(cache: Map<string, string | null>, key: string, value: string | null): void {
  if (cache.size >= MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
}

/** Asks RTK to rewrite one shell command. Returns undefined when unchanged/unsupported/failed. */
export function rewriteBashCommand(command: string, opts: RtkRewriteOptions): Promise<string | undefined> {
  if (typeof command !== "string" || command.trim() === "") return Promise.resolve(undefined);
  if (command.startsWith("rtk ")) return Promise.resolve(undefined);
  if (command.includes("\0")) return Promise.resolve(undefined);
  if (command.includes("<<")) return Promise.resolve(undefined);
  // Never rewrite commands reading the credential store, or shell redirections to a file
  // (the compressed/filtered output could end up in the redirected file).
  if (command.includes(".free-pi")) return Promise.resolve(undefined);
  if (hasOutputRedirect(command)) return Promise.resolve(undefined);
  const cache = opts.cache ?? rewriteCache;
  const cacheKey = `${opts.rtkPath}\0${command}`;
  const cached = cache.get(cacheKey);
  if (cached !== undefined) return Promise.resolve(cached ?? undefined);
  if (opts.signal?.aborted) return Promise.resolve(undefined);

  return new Promise((resolve) => {
    let settled = false;
    let stdout = "";
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      cacheSet(cache, cacheKey, value);
      resolve(value ?? undefined);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(opts.rtkPath, ["rewrite", "--", command], {
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      resolve(undefined);
      return;
    }
    const onAbort = () => {
      try {
        child.kill("SIGKILL");
      } catch {}
      finish(null);
    };
    timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {}
      finish(null);
    }, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    (timer as unknown as { unref?: () => void }).unref?.();
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    if (opts.signal?.aborted) {
      onAbort();
      return;
    }
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (stdout.length < MAX_REWRITE_OUTPUT) stdout += chunk;
      if (stdout.length > MAX_REWRITE_OUTPUT) {
        try {
          child.kill("SIGKILL");
        } catch {}
        finish(null);
      }
    });
    child.on("error", () => finish(null));
    child.on("close", (code) => {
      if (code !== 0 && code !== 3) {
        finish(null);
        return;
      }
      const rewritten = stdout.trim();
      finish(rewritten && rewritten !== command ? rewritten : null);
    });
  });
}

interface RtkExtensionOptions {
  /** Test seam: explicit rtk binary path instead of resolving from the managed bin/PATH. */
  rtkPath?: string;
  /** Test seam: disable resolution entirely. */
  disabled?: boolean;
}

/** Inline Pi extension: rewrites bash tool commands through `rtk rewrite`, fail-open. */
export function createRtkRewriteExtension(opts: RtkExtensionOptions = {}): InlineExtension {
  return {
    name: "free-pi-rtk",
    factory: (pi) => {
      if (opts.disabled || !rtkEnabled()) return;
      const rtkPath = opts.rtkPath ?? resolveManagedToolPath("rtk");
      if (!rtkPath) return;
      const cache = new Map<string, string | null>();
      pi.on("tool_call", async (event, ctx) => {
        if ((event as { toolName?: string }).toolName !== "bash") return;
        const input = (event as { input?: { command?: unknown; background?: unknown } }).input;
        if (input?.background === true) return;
        const command = input?.command;
        if (typeof command !== "string") return;
        const signal = (ctx as { signal?: AbortSignal } | undefined)?.signal;
        const rewritten = await rewriteBashCommand(command, { rtkPath, signal, cache });
        if (rewritten && rewritten !== command) {
          input!.command = rewritten;
        }
      });
    },
  };
}
