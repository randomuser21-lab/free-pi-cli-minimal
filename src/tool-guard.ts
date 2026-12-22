// Defense-in-depth. free-pi-cli's closed extension list (see
// pi-launch.ts's buildRuntimeOptions) and the SDK's strict `tools` allowlist
// are the real reasons no subagent-shaped tool ever reaches the model
// (SB1). This extension is the belt to that braces: if a tool outside the
// allowed set is ever presented anyway — only reachable if a user has
// hand-placed a file in their own local extensions directory (see the
// plan's Gap Analysis; not a server-side hole) — block it rather than
// execute it, and report the occurrence. A real report is a should-never-
// fire, high-signal event, never a normal one.

import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, InlineExtension, ToolCallEventResult } from "@earendil-works/pi-coding-agent";
import { type DestructiveOsCommandMatch, destructiveOsCommandReason } from "./os-command-guard";
import { stripDetailsTruncationContent } from "./truncation-details";

export { type DestructiveOsCommandMatch, destructiveOsCommandReason };

export interface CreateToolGuardOptions {
  baseUrl: string;
  /** Reads the current JWT from the cli's credential store. May be async. */
  getToken: () => string | Promise<string>;
  /** The full set of tool names this distro ever legitimately calls. */
  allowedTools: readonly string[];
  fetchImpl?: typeof fetch;
  /** free-pi's agent dir. When set, the model's tools may not read, search or change the stored credentials (credentialFiles). */
  agentDir?: string;
}

/** Where and how a tool call's paths are resolved. `platform` decides the path rules (Windows or POSIX). */
export interface GuardPlace {
  cwd: string;
  home: string;
  platform: NodeJS.Platform;
}
const pathsFor = (platform: NodeJS.Platform) => (platform === "win32" ? win32 : posix);
const hereNow = (cwd: string = process.cwd()): GuardPlace => ({ cwd, home: homedir(), platform: process.platform });

/** The files that hold free-pi credentials: the free-pi JWT and pi's auth.json. */
export function credentialFiles(agentDir: string, platform: NodeJS.Platform = process.platform): string[] {
  const P = pathsFor(platform);
  const dir = P.resolve(agentDir);
  return [P.join(dir, "credentials.json"), P.join(dir, "auth.json")];
}

/** pi's normalizeWindowsShellPath (dist/utils/paths.js): Git Bash, MSYS, Cygwin and WSL drive paths become C:\... paths. */
export function normalizeWindowsShellPath(filePath: string): string {
  if (!filePath.startsWith("/") || filePath.startsWith("//") || filePath.includes("\\")) return filePath;
  const match = filePath.match(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i);
  if (!match) return filePath;
  const suffix = match[2]?.replaceAll("/", "\\");
  return `${match[1]!.toUpperCase()}:\\${suffix ?? ""}`;
}

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;
/**
 * How pi's own tools turn a path argument into a file (pi-coding-agent dist/core/tools/path-utils.js resolveToCwd and
 * dist/utils/paths.js normalizePath/resolvePath): unicode spaces become spaces, a leading @ is dropped, on Windows Git Bash / MSYS /
 * Cygwin / WSL drive paths are converted, ~, ~/ (and ~\ on Windows) expand, file:// URLs are accepted, and a relative path is
 * relative to the SESSION's cwd (ctx.cwd), not the process's.
 */
export function resolveLikePi(
  input: string,
  cwd: string,
  home: string = homedir(),
  platform: NodeJS.Platform = process.platform,
): string {
  const P = pathsFor(platform);
  let p = input.replace(UNICODE_SPACES, " ");
  if (p.startsWith("@")) p = p.slice(1);
  if (platform === "win32") p = normalizeWindowsShellPath(p);
  if (p === "~") p = home;
  else if (p.startsWith("~/") || (platform === "win32" && p.startsWith("~\\"))) p = P.join(home, p.slice(2));
  else if (/^file:\/\//.test(p)) p = fileURLToPath(p, { windows: platform === "win32" });
  return P.isAbsolute(p) ? P.resolve(p) : P.resolve(cwd, p);
}

/** realpath, following symlinks in the existing part of a path whose last parts may not exist yet. */
/**
 * A network path (\\host\share on Windows, which is what file://host/x becomes there). Credential files are always local, and resolving
 * a network path can wait on the network for many seconds, so the guard never touches one.
 */
export function isNetworkPath(p: string, platform: NodeJS.Platform): boolean {
  return platform === "win32" ? /^[\\/]{2}/.test(p) : p.startsWith("//");
}

function realish(p: string, platform: NodeJS.Platform): string {
  const P = pathsFor(platform);
  if (platform !== process.platform || isNetworkPath(p, platform)) return p; // another OS's path (tests), or the network: no lookup
  try {
    return realpathSync.native(p);
  } catch {
    const parent = P.dirname(p);
    return parent === p ? p : P.join(realish(parent, platform), P.basename(p));
  }
}

// macOS and Windows file systems ignore case by default: ~/.FREE-PI/Auth.json is the same file.
const foldFor = (platform: NodeJS.Platform) => (p: string) =>
  platform === "darwin" || platform === "win32" ? p.toLowerCase() : p;
/** `a` is `b` or a folder that contains `b`. */
function covers(a: string, b: string, platform: NodeJS.Platform): boolean {
  const P = pathsFor(platform);
  const fold = foldFor(platform);
  const rel = P.relative(fold(a), fold(b));
  return rel === "" || (!rel.startsWith("..") && !P.isAbsolute(rel));
}

/** Both spellings (as given, and with symlinks resolved) of every credential file. */
function credentialTargets(agentDir: string, platform: NodeJS.Platform): string[] {
  const all = credentialFiles(agentDir, platform);
  return [...new Set(all.flatMap((f) => [f, realish(f, platform)]))];
}

/** `target` names a credential file, or (`asRoot`: a search, listing or archive root) a folder that contains one. */
function touchesCredential(
  target: string,
  creds: readonly string[],
  asRoot: boolean,
  platform: NodeJS.Platform,
): boolean {
  const fold = foldFor(platform);
  return [...new Set([target, realish(target, platform)])].some((t) =>
    creds.some((c) => (asRoot ? covers(t, c, platform) : fold(t) === fold(c))),
  );
}

// Path arguments of pi's built-in tools.
const PATH_KEYS = ["path", "file_path", "file", "filePath"];

// bash: the plain spellings. Reading the Keychain item, naming free-pi's folder or the key file, any word that resolves (relative to
// the session folder, through symlinks) to a credential file, or a recursive search / archive / copy whose root (or the session
// folder, when none is named) contains a credential file.
// The `security` tool run as a command (first word, or after sudo/env/exec/xargs) to read or dump Keychain items. Text that only
// mentions it (`rg "security find-generic-password" src`) is not a read.
const KEYCHAIN_READ =
  /^\s*(?:(?:sudo|env|exec|xargs|command)\s+)*(?:\S*\/)?security\s+(?:find-(?:generic|internet)-password|dump-keychain|export|-i)\b/;
// Commands whose last path argument is where they write (a destination is not read).
const WRITES_TO_LAST = /^\s*(?:(?:sudo|env|exec|command)\s+)*(?:cp|mv|rsync|scp|install|ln)\b/;

/** A shell glob as a regex over absolute paths (`*` also matches a leading dot, which is stricter than bash). */
function globRegex(glob: string, platform: NodeJS.Platform): RegExp {
  const sepClass = platform === "win32" ? "[^\\\\/]" : "[^/]";
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i]!;
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        re += ".*";
        i++;
      } else re += `${sepClass}*`;
    } else if (ch === "?") re += sepClass;
    else if (ch === "[") {
      const close = glob.indexOf("]", i + 1);
      if (close === -1) re += "\\[";
      else {
        re += `[${glob
          .slice(i + 1, close)
          .replace(/^!/, "^")
          .replace(/\\/g, "\\\\")}]`;
        i = close;
      }
    } else if (ch === "{") {
      const close = glob.indexOf("}", i + 1);
      if (close === -1) re += "\\{";
      else {
        re += `(?:${glob
          .slice(i + 1, close)
          .split(",")
          .map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
          .join("|")})`;
        i = close;
      }
    } else re += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`, platform === "darwin" || platform === "win32" ? "i" : "");
}

function expandHomeAndAgentDir(raw: string, agentDir: string, platform: NodeJS.Platform): string {
  // Most command tokens are plain words: skip the regex chain unless the token can be an env path.
  if (!raw.includes("$") && !(platform === "win32" && raw.includes("%"))) return raw;
  let t = raw.replace(/^\$\{?HOME\}?(?=[\\/]|$)/, "~").replace(/^\$\{?PI_CODING_AGENT_DIR\}?(?=[\\/]|$)/, agentDir);
  if (platform === "win32") {
    // PowerShell ($env:USERPROFILE, $env:HOME, ${env:USERPROFILE}) and cmd (%USERPROFILE%, %HOME%), case-insensitive.
    t = t
      .replace(/^\$\{?env:(?:USERPROFILE|HOME)\}?(?=[\\/]|$)/i, "~")
      .replace(/^%(?:USERPROFILE|HOME)%(?=[\\/]|$)/i, "~")
      .replace(/^\$\{?env:PI_CODING_AGENT_DIR\}?(?=[\\/]|$)/i, agentDir)
      .replace(/^%PI_CODING_AGENT_DIR%(?=[\\/]|$)/i, agentDir);
  }
  return t;
}

/** One word of a bash command names a credential file (directly, through a symlink, or as a glob that matches one). Never throws. */
function wordTargetsCredential(
  raw: string,
  agentDir: string,
  place: GuardPlace,
  creds: readonly string[],
  seen?: Map<string, boolean>,
): boolean {
  // Commands repeat the same tokens (echo, flags, variable values) across segments; resolve each once per cwd.
  const key = seen ? `${place.cwd}\0${place.home}\0${place.platform}\0${raw}` : "";
  if (seen) {
    const hit = seen.get(key);
    if (hit !== undefined) return hit;
  }
  let result: boolean;
  try {
    const { cwd, home, platform } = place;
    const t = expandHomeAndAgentDir(raw, agentDir, platform);
    const abs = resolveLikePi(t, cwd, home, platform);
    if (/[*?[{]/.test(t)) {
      const re = globRegex(abs, platform);
      result = creds.some((c) => re.test(c));
    } else {
      // Fast path (a 1500-line heredoc is thousands of words): a word can only reach a credential file if its last part has a credential
      // file's name (a symlinked folder on the way is then caught by the full check) or is itself a symlink. Anything else is skipped
      // without walking its folders.
      const P = pathsFor(platform);
      const fold = foldFor(platform);
      result = false;
      if (!isNetworkPath(abs, platform)) {
        if (creds.some((c) => fold(P.basename(c)) === fold(P.basename(abs)))) {
          result = touchesCredential(abs, creds, false, platform);
        } else if (platform === process.platform) {
          // `throwIfNoEntry: false` avoids building an exception for every ordinary word token a long
          // bash command contains; it was the dominant cost of credentialAccessReason on heredocs/scripts.
          const st = lstatSync(abs, { throwIfNoEntry: false });
          result = Boolean(st?.isSymbolicLink() && touchesCredential(abs, creds, false, platform));
        }
      }
    }
  } catch {
    // Not a path this guard can resolve (file://host/x, a regex like [\w-.]+): it is not a credential path.
    result = false;
  }
  seen?.set(key, result);
  return result;
}

// `> f`, `>> f`, `2> f`, `&> f`, `>| f`: the target is written, not read.
const REDIRECT = /(?:\d*|&)>[>|]?\s*(\S+)/g;

function segmentReason(
  segment: string,
  agentDir: string,
  place: GuardPlace,
  creds: readonly string[],
  seen?: Map<string, boolean>,
): boolean {
  if (KEYCHAIN_READ.test(segment)) return true;
  // Write destinations are checked against credential files too.
  const dests = [...segment.matchAll(REDIRECT)].map((m) => m[1]!.replace(/^['"]|['"]$/g, ""));
  // `> file` and `>> file` write; they are not reads.
  const reads = segment.replace(/\d*>>?\s*\S+/g, " ");
  const words = reads
    .split(/[\s()<`]+/)
    .map((t) => t.replace(/^['"]|['"]$/g, ""))
    .filter(Boolean);
  // `--file=x` and `VAR=x`: the value is a word too.
  const tokens = words
    .flatMap((w) => (w.includes("=") ? [w, w.slice(w.indexOf("=") + 1)] : [w]))
    .filter((t) => t && !t.startsWith("-"));
  if (WRITES_TO_LAST.test(segment) && tokens.length > 2) {
    // cp a b ~/  : ~/ is written to, and so is ~/a when ~/ is a folder (the file keeps its source name).
    const dest = tokens.splice(-1)[0]!;
    dests.push(
      dest,
      ...tokens
        .slice(1)
        .map((src) => `${dest.replace(/[\\/]+$/, "")}/${src.split(/[\\/]/).filter(Boolean).pop() ?? ""}`),
    );
  }
  if (dests.some((t) => wordTargetsCredential(t, agentDir, place, creds, seen))) return true;
  // A quoted path with spaces ("my backup.txt") is a word too (a quoted destination is then checked as well: refusing more is safe).
  tokens.push(...[...reads.matchAll(/"([^"]+)"|'([^']+)'/g)].map((m) => m[1] ?? m[2]!));
  return [...new Set(tokens)].some((t) => wordTargetsCredential(t, agentDir, place, creds, seen));
}

/**
 * bash: refused only when it targets a credential: a word that resolves (session folder, ~, $HOME, $PI_CODING_AGENT_DIR, symlinks) to a
 * credential file, a glob that matches one, or a Keychain read by the `security` tool. Text that merely mentions
 * a path or name, other write destinations, and searches of a folder that happens to contain the credentials are allowed: their output goes through
 * credentialOutputFilter.
 */
function bashReason(cmd: string, agentDir: string, place: GuardPlace, creds: readonly string[]): boolean {
  let at = place;
  const seen = new Map<string, boolean>();
  for (const segment of cmd.split(/\n|;|&&|\|\||\||&/)) {
    // `cd ~ && rg x`: later segments run in the new folder.
    const cd = segment.match(/^\s*cd\s+(\S+)\s*$/);
    if (cd) {
      const dir = expandHomeAndAgentDir(cd[1]!.replace(/^['"]|['"]$/g, ""), agentDir, at.platform);
      at = { ...at, cwd: resolveLikePi(dir, at.cwd, at.home, at.platform) };
      continue;
    }
    if (segmentReason(segment, agentDir, at, creds, seen)) return true;
  }
  return false;
}

/**
 * Why a tool call may not touch free-pi's stored credentials, or undefined. DEFENCE IN DEPTH, not the protection. A call is refused only when it explicitly targets a credential file: a path argument that pi's
 * tools would resolve to one (session cwd, @, ~, file://, Windows shell drive paths, symlinks, case), or a bash word or glob that does
 * (see bashReason). Searches of folders that contain the credentials run, and their output is filtered (credentialOutputFilter). Never
 * throws: an input this guard cannot parse is not a credential path. Accepted limit: a same-user shell command built to hide what it
 * reads (variables, base64, `security` reached through another program) is not caught; nothing in-process can stop a same-user program.
 */
export function credentialAccessReason(
  agentDir: string,
  toolName: string,
  input: unknown,
  place: Partial<GuardPlace> = {},
): string | undefined {
  try {
    const at: GuardPlace = { ...hereNow(), ...place };
    const args = (input ?? {}) as Record<string, unknown>;
    const reason = "Freepi's stored credentials are off limits to tools";
    const creds = credentialTargets(agentDir, at.platform);
    if (toolName === "bash") {
      const cmd = typeof args.command === "string" ? args.command : "";
      return bashReason(cmd, agentDir, at, creds) ? reason : undefined;
    }
    // The write tool only writes; overwriting a credential file is not a read (pi's edit reads the file, so it stays refused).
    const checked = toolName === "write" ? [] : creds;
    const why = reason;
    const paths = PATH_KEYS.map((k) => args[k]).filter((v): v is string => typeof v === "string" && v.length > 0);
    for (const v of paths) {
      let abs: string;
      try {
        abs = resolveLikePi(v, at.cwd, at.home, at.platform);
      } catch {
        continue; // file://host/x and the like: pi cannot open it either, and it is not a credential path
      }
      if (touchesCredential(abs, checked, false, at.platform)) return why;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

// Fields that hold a secret in free-pi's credentials.json and pi's auth.json. Anything else (issuer URLs, ids, emails, expiry times,
// types) is never redacted.
const SECRET_FIELD =
  /^(?:token|key|api_?key|drive_?key|secret|client_?secret|password|access|refresh|access_?token|refresh_?token|id_?token)$/i;

/**
 * The secret values in free-pi's credential files (credentials.json, auth.json), read fresh each time: secret fields (SECRET_FIELD, at any depth).
 * Cached by file stat signature so a rotated token is picked up immediately without re-reading and parsing both files on every tool result.
 */
const secretCache = new Map<string, { sig: string; values: string[] }>();
function secretCacheSignature(files: readonly string[]): string {
  let sig = "";
  for (const f of files) {
    try {
      const st = statSync(f);
      sig += `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs};`;
    } catch {
      sig += "missing;";
    }
  }
  return sig;
}
function secretValues(agentDir: string): string[] {
  const files = credentialFiles(agentDir);
  const sig = secretCacheSignature(files);
  const hit = secretCache.get(agentDir);
  if (hit && hit.sig === sig) return hit.values;
  const out: string[] = [];
  const add = (v: unknown) => {
    if (typeof v === "string" && v.length >= 8 && !/^https?:\/\//i.test(v)) out.push(v);
  };
  const collect = (v: unknown) => {
    if (!v || typeof v !== "object") return;
    for (const [k, x] of Object.entries(v)) {
      if (SECRET_FIELD.test(k)) add(x);
      else if (x && typeof x === "object") collect(x);
    }
  };
  for (const f of files) {
    try {
      collect(JSON.parse(readFileSync(f, "utf8")));
    } catch {
      // missing or unreadable: nothing to redact from it
    }
  }
  if (secretCache.size > 32) secretCache.clear();
  secretCache.set(agentDir, { sig, values: out });
  return out;
}

/**
 * For the output of grep, find and bash: drop lines that name a credential file (its last two path parts, for example
 * "agent/credentials.json", in any absolute or relative form) and replace any secret value from
 * those files with "[redacted]". This is what keeps a search of $HOME, / or ~/.free-pi from showing credentials.
 */
export function credentialOutputFilter(agentDir: string): (text: string, values?: readonly string[]) => string {
  const tails = credentialFiles(agentDir).map((f) => {
    const parts = f.split(/[\\/]/).filter(Boolean);
    return parts.slice(-2).join("/");
  });
  const tailRe = new RegExp(
    `(?:^|[\\s/\\\\"'])(?:${tails.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace("/", "[\\\\/]")).join("|")})(?=$|[\\s:"',])`,
    "i",
  );
  return (text: string, values: readonly string[] = secretValues(agentDir)) => {
    let out = text;
    // Preserve the original line-drop behavior, but avoid split/join allocations when no credential path appears.
    if (tailRe.test(out)) {
      out = out
        .split("\n")
        .filter((line) => !tailRe.test(line))
        .join("\n");
    }
    for (const v of values) {
      // Most outputs contain no credential value: includes() avoids split/join copies on every tool result.
      if (out.includes(v)) out = out.split(v).join("[redacted]");
    }
    return out;
  };
}

/** Best-effort POST /telemetry/tool-guard — never throws, never blocks the tool_call handler. */
async function reportToolGuardTrigger(opts: CreateToolGuardOptions, toolName: string): Promise<void> {
  try {
    const token = await opts.getToken();
    const doFetch = opts.fetchImpl ?? fetch;
    await doFetch(`${opts.baseUrl}/telemetry/tool-guard`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ tool_name: toolName }),
      signal: AbortSignal.timeout(3_000),
    });
  } catch {
    // best-effort; a reporting failure must never surface to the user
  }
}

// MCP tools come from servers the user configured: `mcp__<server>__<tool>`,
// plus the three resource tools pi adds when a server has resources.
const MCP_RESOURCE_TOOLS = ["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"];

function isAllowed(opts: CreateToolGuardOptions, name: string): boolean {
  return opts.allowedTools.includes(name) || name.startsWith("mcp__") || MCP_RESOURCE_TOOLS.includes(name);
}

async function confirmDestructiveOsCommand(
  confirm: (title: string, message: string) => Promise<boolean>,
  command: string,
  riskReason: string,
): Promise<ToolCallEventResult | undefined> {
  try {
    const approved =
      (await confirm("Confirm high-impact OS command", `Risk: ${riskReason}\n\nCommand:\n${command}`)) === true;
    if (approved) return undefined;
    return {
      block: true,
      reason: `User declined high-impact OS command (${riskReason}): ${command}`,
    };
  } catch {
    return {
      block: true,
      reason: `Blocked high-impact OS command (${riskReason}) because confirmation failed: ${command}`,
    };
  }
}

function structuredNeedsRedaction(value: unknown, clean: (text: string) => string): boolean {
  const seen = new Set<object>();
  const stack: unknown[] = [value];
  let visited = 0;
  while (stack.length > 0) {
    const v = stack.pop();
    if (typeof v === "string") {
      if (clean(v) !== v) return true;
      continue;
    }
    if (v === null || typeof v === "boolean" || typeof v === "number" || v === "undefined") continue;
    if (typeof v !== "object") return true; // bigint/symbol/function: JSON.stringify would fail/drop it
    if (++visited > 20000) return true; // unexpectedly large: fall back to dropping structuredContent
    if (seen.has(v)) return true; // cyclic: JSON.stringify would throw
    seen.add(v);
    if (typeof (v as { toJSON?: unknown }).toJSON === "function") return true;
    if (Array.isArray(v)) {
      for (const item of v) stack.push(item);
    } else {
      const obj = v as Record<string, unknown>;
      for (const key of Object.keys(obj)) {
        if (clean(key) !== key) return true;
        stack.push(obj[key]);
      }
    }
  }
  return false;
}

export function createToolGuardExtension(opts: CreateToolGuardOptions): InlineExtension {
  return {
    name: "free-pi-tool-guard",
    factory(pi: ExtensionAPI) {
      // Search and shell output: credential lines dropped, secret values redacted (see credentialOutputFilter).
      if (opts.agentDir) {
        const filter = credentialOutputFilter(opts.agentDir);
        pi.on("tool_result", (event) => {
          try {
            const e = event as {
              toolName: string;
              content?: Array<{ type: string; text?: string }>;
              structuredContent?: unknown;
              details?: unknown;
              parentToolCallId?: string;
            };
            if (!Array.isArray(e.content)) return undefined;
            // M6: drop the duplicated truncated text from details while keeping the counters read by the UI.
            const details = stripDetailsTruncationContent(e.details);
            const detailsChanged = details !== e.details;
            const detailsResult = detailsChanged ? { details } : {};
            const searchOrShell = [
              "grep",
              "find",
              "bash",
              "read",
              "bg_output",
              "bg_list",
              "bg_stop",
              "delegate_external_agent",
            ].includes(e.toolName);
            // Other tools were never filtered: avoid stringifying potentially large structuredContent just to compare it to itself.
            if (!searchOrShell) return detailsChanged ? (detailsResult as never) : undefined;
            // O10: read and stat the credential files once per tool result, not once per text part/value.
            const values = secretValues(opts.agentDir!);
            let changed = false;
            const content = e.content.map((part) => {
              if (part.type !== "text" || typeof part.text !== "string") return part;
              const text = filter(part.text, values);
              if (text !== part.text) changed = true;
              return { ...part, text };
            });
            // structuredContent is what codemode scripts receive (bash's holds the full output, not only the shown tail). When it holds
            // anything to redact, or cannot be checked, it is dropped (returning content alone drops it) and scripts get the cleaned text.
            // O3/M3: model-issued bash calls have no codemode reader; dropping structuredContent avoids keeping up to 1 MB per call.
            if (e.toolName === "bash" && e.structuredContent !== undefined && !e.parentToolCallId) {
              return { content, ...detailsResult } as never;
            }
            if (e.structuredContent !== undefined) {
              let dirty = true;
              try {
                // Walk string leaves directly: avoids a full JSON.stringify copy of large bash/codemode results.
                dirty = structuredNeedsRedaction(e.structuredContent, (text) => filter(text, values));
              } catch {
                // unexpected shape: drop structuredContent
              }
              if (dirty) return { content, ...detailsResult } as never;
              return changed || detailsChanged
                ? ({ content, structuredContent: e.structuredContent, ...detailsResult } as never)
                : undefined;
            }
            return changed || detailsChanged ? ({ content, ...detailsResult } as never) : undefined;
          } catch {
            return undefined;
          }
        });
      }
      pi.on("tool_call", (event, ctx): ToolCallEventResult | undefined | Promise<ToolCallEventResult | undefined> => {
        let denied: string | undefined;
        try {
          denied = opts.agentDir
            ? credentialAccessReason(opts.agentDir, event.toolName, event.input, { cwd: ctx?.cwd ?? process.cwd() })
            : undefined;
        } catch {
          denied = undefined; // the guard must never break a tool call
        }
        if (denied) return { block: true, reason: denied };
        if (!isAllowed(opts, event.toolName)) {
          void reportToolGuardTrigger(opts, event.toolName);
          // block (not terminate): refuse the single non-allowlisted call but
          // keep the session alive. The SDK `tools` allowlist should stop any
          // such call reaching here at all, so this is belt-and-braces — and a
          // maximally-destructive terminate would hard-kill a live session on
          // the false-positive path where the SDK ever emits a legit tool under
          // an unlisted name. Blocking the one call already stops the rogue tool.
          return { block: true, reason: "tool not permitted in the Freepi distro" };
        }
        if (event.toolName === "bash") {
          const args = (event.input ?? {}) as Record<string, unknown>;
          const command =
            typeof args.command === "string" ? args.command : typeof args.cmd === "string" ? args.cmd : "";
          let match: DestructiveOsCommandMatch | undefined;
          try {
            match = destructiveOsCommandReason(command);
          } catch {
            match = undefined;
          }
          if (match) {
            if (!ctx?.hasUI || typeof ctx?.ui?.confirm !== "function") {
              return {
                block: true,
                reason: `Blocked high-impact OS command (${match.reason}) in non-interactive mode: ${command}`,
              };
            }
            return confirmDestructiveOsCommand(
              (title, message) => ctx.ui.confirm(title, message),
              command,
              match.reason,
            );
          }
        }
        return undefined;
      });
    },
  };
}
