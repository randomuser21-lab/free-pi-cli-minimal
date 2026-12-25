// Defense-in-depth. free-pi-cli's closed extension list (see
// pi-launch.ts's buildRuntimeOptions) and the SDK's strict `tools` allowlist
// are the real reasons no disallowed tool ever reaches the model
// (SB1). This extension is the belt to that braces: if a tool outside the
// allowed set is ever presented anyway — only reachable if a user has
// hand-placed a file in their own local extensions directory (see the
// plan's Gap Analysis; not a server-side hole) — block it rather than
// execute it, and report the occurrence. A real report is a should-never-
// fire, high-signal event, never a normal one.

import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { posix } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, InlineExtension, ToolCallEventResult } from "@earendil-works/pi-coding-agent";
import { type DestructiveOsCommandMatch, destructiveOsCommandReason } from "./os-command-guard";
import { stripDetailsTruncationContent } from "./truncation-details";

export { type DestructiveOsCommandMatch, destructiveOsCommandReason };

interface CreateToolGuardOptions {
  baseUrl: string;
  /** Reads the current JWT from the cli's credential store. May be async. */
  getToken: () => string | Promise<string>;
  /** The full set of tool names this distro ever legitimately calls. */
  allowedTools: readonly string[];
  fetchImpl?: typeof fetch;
  /** free-pi's agent dir. When set, the model's tools may not read, search or change the stored credentials (credentialFiles). */
  agentDir?: string;
}

/** Where and how a tool call's paths are resolved. */
interface GuardPlace {
  cwd: string;
  home: string;
  platform?: NodeJS.Platform;
}
const hereNow = (cwd: string = process.cwd()): GuardPlace => ({ cwd, home: homedir(), platform: process.platform });

/** The files that hold free-pi credentials, including legacy files left behind by older versions. */
function credentialFiles(agentDir: string): string[] {
  const dir = posix.resolve(agentDir);
  const files = [
    posix.join(dir, "credentials.json"),
    posix.join(dir, "auth.json"),
    posix.join(dir, "agent-drive.json"),
    posix.join(dir, "secret-vault.json"),
    posix.join(dir, "mcp-auth.json"),
    posix.join(dir, "mcp.json"),
    posix.join(dir, "..", "byo-credentials.json"),
  ];
  try {
    for (const name of readdirSync(dir)) {
      if (/^agent-drive-.+\.json$/.test(name)) files.push(posix.join(dir, name));
    }
  } catch {
    // missing or unreadable agent dir
  }
  return files;
}

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;
/**
 * How pi's own tools turn a path argument into a file: unicode spaces become spaces, a leading @ is dropped,
 * ~ and ~/ expand, file:// URLs are accepted, and a relative path is relative to the SESSION's cwd (ctx.cwd).
 */
export function resolveLikePi(input: string, cwd: string, home: string = homedir()): string {
  let p = input.replace(UNICODE_SPACES, " ");
  if (p.startsWith("@")) p = p.slice(1);
  if (p === "~") p = home;
  else if (p.startsWith("~/")) p = posix.join(home, p.slice(2));
  else if (/^file:\/\//.test(p)) p = fileURLToPath(p);
  return posix.isAbsolute(p) ? posix.resolve(p) : posix.resolve(cwd, p);
}

/** A network path (//host/share). Credential files are always local, so the guard never touches one. */
function isNetworkPath(p: string): boolean {
  return p.startsWith("//");
}

function realish(p: string): string {
  if (isNetworkPath(p)) return p;
  try {
    return realpathSync.native(p);
  } catch {
    const parent = posix.dirname(p);
    return parent === p ? p : posix.join(realish(parent), posix.basename(p));
  }
}

// macOS file systems ignore case by default: ~/.FREE-PI/Auth.json is the same file.
const foldFor =
  (platform: NodeJS.Platform = process.platform) =>
  (p: string) =>
    platform === "darwin" ? p.toLowerCase() : p;
/** `a` is `b` or a folder that contains `b`. */
function covers(a: string, b: string, platform: NodeJS.Platform): boolean {
  const fold = foldFor(platform);
  const rel = posix.relative(fold(a), fold(b));
  return rel === "" || (!rel.startsWith("..") && !posix.isAbsolute(rel));
}

/** Both spellings (as given, and with symlinks resolved) of every credential file. */
function credentialTargets(agentDir: string): string[] {
  const all = credentialFiles(agentDir);
  return [...new Set(all.flatMap((f) => [f, realish(f)]))];
}

/** `target` names a credential file, or (`asRoot`: a search, listing or archive root) a folder that contains one. */
function touchesCredential(
  target: string,
  creds: readonly string[],
  asRoot: boolean,
  platform: NodeJS.Platform,
): boolean {
  const fold = foldFor(platform);
  return [...new Set([target, realish(target)])].some((t) =>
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
  /^\s*(?:(?:sudo|env|exec|xargs|command|nohup|time|nice|timeout|stdbuf|setsid)\s+(?:\S+\s+)*)*(?:\S*\/)?security\s+(?:find-(?:generic|internet)-password|dump-keychain|export|-i)\b/;
// Commands whose last path argument is where they write (a destination is not read).
const WRITES_TO_LAST = /^\s*(?:(?:sudo|env|exec|command)\s+)*(?:cp|mv|rsync|scp|install|ln)\b/;

/** A shell glob as a regex over absolute paths (`*` also matches a leading dot, which is stricter than bash). */
function globRegex(glob: string, platform: NodeJS.Platform): RegExp {
  const sepClass = "[^/]";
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
  return new RegExp(`^${re}$`, platform === "darwin" ? "i" : "");
}

function expandHomeAndAgentDir(raw: string, agentDir: string): string {
  // Most command tokens are plain words: skip the regex chain unless the token can be an env path.
  if (!raw.includes("$")) return raw;
  return raw.replace(/^\$\{?HOME\}?(?=[\\/]|$)/, "~").replace(/^\$\{?PI_CODING_AGENT_DIR\}?(?=[\\/]|$)/, agentDir);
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
  const key = seen ? `${place.cwd}\0${place.home}\0${raw}` : "";
  if (seen) {
    const hit = seen.get(key);
    if (hit !== undefined) return hit;
  }
  let result: boolean;
  try {
    const { cwd, home } = place;
    const platform = place.platform ?? process.platform;
    const t = expandHomeAndAgentDir(raw, agentDir);
    const abs = resolveLikePi(t, cwd, home);
    if (/[*?[{]/.test(t)) {
      const re = globRegex(abs, platform);
      result = creds.some((c) => re.test(c));
    } else {
      // Fast path (a 1500-line heredoc is thousands of words): a word can only reach a credential file if its last part has a credential
      // file's name (a symlinked folder on the way is then caught by the full check) or is itself a symlink. Anything else is skipped
      // without walking its folders.
      const fold = foldFor(platform);
      result = false;
      if (!isNetworkPath(abs)) {
        if (creds.some((c) => fold(posix.basename(c)) === fold(posix.basename(abs)))) {
          result = touchesCredential(abs, creds, false, platform);
        } else {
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
    // A quoted path can sit inside a longer expression: readFileSync('<cred>', 'utf8'). Split
    // on common argument/expression delimiters so the embedded path is still examined.
    .flatMap((w) => [w, ...w.split(/["'`,;=()+\[\]{}]+/)])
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
  if ([...new Set(tokens)].some((t) => wordTargetsCredential(t, agentDir, place, creds, seen))) return true;
  // find/xargs/tar can read credential contents through -exec or archive creation without naming a credential file.
  if (/\b(?:find|xargs|tar)\b/.test(segment)) {
    const platform = place.platform ?? process.platform;
    const fold = foldFor(platform);
    for (const t of new Set(tokens)) {
      try {
        const abs = resolveLikePi(expandHomeAndAgentDir(t, agentDir), place.cwd, place.home);
        // Only the agent dir (or below it) and explicit credential paths count: a search rooted
        // at $HOME or / merely contains the store, and its output is filtered instead.
        const inAgentDir = covers(agentDir, abs, platform);
        const namesCredential = creds.some((c) => fold(abs) === fold(c));
        if (!isNetworkPath(abs) && (inAgentDir || namesCredential)) return true;
      } catch {
        // unparseable token
      }
    }
  }
  return false;
}

/**
 * bash: refused only when it targets a credential: a word that resolves (session folder, ~, $HOME, $PI_CODING_AGENT_DIR, symlinks) to a
 * credential file, a glob that matches one, or a Keychain read by the `security` tool. Text that merely mentions
 * a path or name, other write destinations, and searches of a folder that happens to contain the credentials are allowed: their output goes through
 * credentialOutputFilter.
 */
function bashReason(cmd: string, agentDir: string, place: GuardPlace, creds: readonly string[]): boolean {
  // Unwrap shell eval and `su -c` payloads: they are executed as commands and must face the same guard.
  for (const m of cmd.matchAll(/(?:^|[;&|\n])\s*(?:eval|(?:sudo\s+)?su\s+-c)\s+(?:"([^"]+)"|'([^']+)'|(\S+))/g)) {
    const inner = m[1] ?? m[2] ?? m[3];
    if (inner && inner !== cmd && bashReason(inner, agentDir, place, creds)) return true;
  }
  let at = place;
  const seen = new Map<string, boolean>();
  for (const segment of cmd.split(/\n|;|&&|\|\||\||&/)) {
    // `cd ~ && rg x`: later segments run in the new folder.
    const cd = segment.match(/^\s*cd\s+(\S+)\s*$/);
    if (cd) {
      const dir = expandHomeAndAgentDir(cd[1]!.replace(/^['"]|['"]$/g, ""), agentDir);
      at = { ...at, cwd: resolveLikePi(dir, at.cwd, at.home) };
      continue;
    }
    if (segmentReason(segment, agentDir, at, creds, seen)) return true;
  }
  return false;
}

/**
 * Why a tool call may not touch free-pi's stored credentials, or undefined. DEFENCE IN DEPTH, not the protection. A call is refused only when it explicitly targets a credential file: a path argument that pi's
 * tools would resolve to one (session cwd, @, ~, file://, symlinks, case), or a bash word or glob that does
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
    const creds = credentialTargets(agentDir);
    if (toolName === "bash") {
      const cmd = typeof args.command === "string" ? args.command : "";
      return bashReason(cmd, agentDir, at, creds) ? reason : undefined;
    }
    const why = reason;
    const paths = PATH_KEYS.map((k) => args[k]).filter((v): v is string => typeof v === "string" && v.length > 0);
    for (const v of paths) {
      let abs: string;
      try {
        abs = resolveLikePi(v, at.cwd, at.home);
      } catch {
        continue; // file://host/x and the like: pi cannot open it either, and it is not a credential path
      }
      if (touchesCredential(abs, creds, false, at.platform ?? process.platform)) return why;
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
  const collectAllStrings = (v: unknown) => {
    if (typeof v === "string") add(v);
    else if (v && typeof v === "object") {
      for (const x of Object.values(v)) collectAllStrings(x);
    }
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
      const parsed = JSON.parse(readFileSync(f, "utf8"));
      // Legacy BYO / Drive / Secret Shield files use provider names or arbitrary keys, so redact every string value.
      if (/(?:byo-credentials|agent-drive(?:-[^/]+)?|secret-vault)\.json$/i.test(f)) collectAllStrings(parsed);
      else collect(parsed);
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
const TAIL_LEFT = /[\s/"']/;
const TAIL_RIGHT = /[\s:"',]/;

/** True when `line` names one of the credential path tails, bounded like the old alternation regex. */
function lineHasCredentialTail(line: string, tails: readonly string[]): boolean {
  if (!tails.length) return false;
  const lower = line.toLowerCase();
  for (const tail of tails) {
    let idx = lower.indexOf(tail);
    while (idx !== -1) {
      const left = idx === 0 || TAIL_LEFT.test(line[idx - 1]!);
      const right = idx + tail.length === line.length || TAIL_RIGHT.test(line[idx + tail.length]!);
      if (left && right) return true;
      idx = lower.indexOf(tail, idx + 1);
    }
  }
  return false;
}

function credentialOutputFilter(agentDir: string): (text: string, values?: readonly string[]) => string {
  let tails: string[] = [];
  let tailsAt = 0;
  const encodedCache = new Map<string, string[]>();
  return (text: string, values: readonly string[] = secretValues(agentDir)) => {
    let out = text;
    const now = Date.now();
    if (!tails.length || now - tailsAt > 1_000) {
      tails = [
        ...new Set(
          credentialFiles(agentDir)
            .flatMap((f) => {
              const parts = f.split("/").filter(Boolean);
              return [parts.slice(-2).join("/"), parts.at(-1) ?? ""];
            })
            .filter(Boolean)
            .map((t) => t.toLowerCase()),
        ),
      ];
      tailsAt = now;
    }
    // Preserve the original line-drop behavior, but avoid split/join allocations when no credential path appears.
    if (lineHasCredentialTail(out, tails)) {
      out = out
        .split("\n")
        .filter((line) => !lineHasCredentialTail(line, tails))
        .join("\n");
    }
    for (const v of values) {
      let variants = encodedCache.get(v);
      if (!variants) {
        variants = [v];
        try {
          const buf = Buffer.from(v, "utf8");
          const b64 = buf.toString("base64");
          const hex = buf.toString("hex");
          variants.push(b64, buf.toString("base64url"), hex, hex.toUpperCase(), b64.replace(/=+$/, ""));
        } catch {}
        if (encodedCache.size > 128) encodedCache.clear();
        encodedCache.set(v, variants);
      }
      for (const encoded of variants) {
        if (encoded.length >= 8 && out.includes(encoded)) out = out.split(encoded).join("[redacted]");
      }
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
      redirect: "error",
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
            const unfiltered =
              e.toolName === "web_search" ||
              e.toolName === "docs_lookup" ||
              e.toolName === "find_skill" ||
              e.toolName === "ask_user";
            // Filter every tool's text except harness-authored web/skill/choice outputs; a new tool is covered by default.
            if (unfiltered) return detailsChanged ? (detailsResult as never) : undefined;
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
