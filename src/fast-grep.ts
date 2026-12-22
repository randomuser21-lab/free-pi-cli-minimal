// Fast grep path for the default (no-context) case: same ripgrep invocation as pi's
// grep tool, but plain `path\0line:text` output instead of `--json` + JSON.parse on
// every matched line. Context searches still use pi's implementation, which reads
// surrounding lines itself. Falls back to pi's tool when rg is not installed yet.
import { spawn } from "node:child_process";
import { statSync } from "node:fs";
import { basename, relative } from "node:path";
import { DEFAULT_MAX_BYTES, formatSize, truncateHead } from "@earendil-works/pi-coding-agent";
import { resolveManagedToolPath } from "./managed-tools";
import { resolveLikePi } from "./tool-guard";
import { withoutTruncationContent } from "./truncation-details";

export interface FastGrepParams {
  pattern: string;
  path?: string;
  glob?: string;
  ignoreCase?: boolean;
  literal?: boolean;
  context?: number;
  limit?: number;
}

export interface FastGrepContext {
  cwd?: string;
}

export interface FastGrepResult {
  content: Array<{ type: "text"; text: string }>;
  details?: Record<string, unknown>;
}

const DEFAULT_LIMIT = 100;
const LONG_LINE = 64 * 1024;
const GREP_MAX_LINE_LENGTH = 500; // matches pi-coding-agent 1.2.0 truncate.js

function truncateLine(line: string): { text: string; wasTruncated: boolean } {
  if (line.length <= GREP_MAX_LINE_LENGTH) return { text: line, wasTruncated: false };
  return { text: `${line.slice(0, GREP_MAX_LINE_LENGTH)}... [truncated]`, wasTruncated: true };
}

interface GrepRecord {
  filePath: string;
  lineNumber: number;
  lineText: string;
}

function parseRecordParts(filePath: string, rest: string): GrepRecord | undefined {
  const colon = rest.indexOf(":");
  if (colon <= 0) return undefined;
  const lineNumber = Number(rest.slice(0, colon));
  if (!Number.isInteger(lineNumber) || lineNumber < 1) return undefined;
  return { filePath, lineNumber, lineText: rest.slice(colon + 1) };
}

function parseColonRecord(line: string): GrepRecord | undefined {
  // Defensive fallback for a non-standard rg that ignores --null: path:line:text.
  const m = /^(.+):(\d+):(.*)$/.exec(line);
  if (!m) return undefined;
  return { filePath: m[1]!, lineNumber: Number(m[2]), lineText: m[3]! };
}

export function fastGrepExecute(
  cwd: string,
  params: FastGrepParams,
  signal: AbortSignal | undefined,
  ctx: FastGrepContext | undefined,
  runFallback: () => Promise<unknown>,
): Promise<unknown> {
  const contextValue = params.context && params.context > 0 ? params.context : 0;
  if (contextValue > 0) return runFallback();
  if (signal?.aborted) return Promise.reject(new Error("Operation aborted"));

  const searchPath = resolveLikePi(params.path || ".", ctx?.cwd || cwd);
  let isDirectory: boolean;
  try {
    isDirectory = statSync(searchPath).isDirectory();
  } catch {
    return Promise.reject(new Error(`Path not found: ${searchPath}`));
  }
  // ripgrep's NUL-delimited fast format only carries text matches; binary-file matches and
  // warnings are emitted as plain lines. A file path target is rare enough to use pi's parser.
  if (!isDirectory) return runFallback();
  const rgPath = resolveManagedToolPath("rg");
  if (!rgPath) return runFallback();

  const effectiveLimit = Math.max(1, params.limit ?? DEFAULT_LIMIT);
  const args = ["--line-number", "--color=never", "--hidden", "--with-filename", "--null"];
  if (params.ignoreCase) args.push("--ignore-case");
  if (params.literal) args.push("--fixed-strings");
  if (params.glob) args.push("--glob", params.glob);
  args.push("--", params.pattern, searchPath);

  const formatPath = (filePath: string): string => {
    if (isDirectory) {
      const rel = relative(searchPath, filePath);
      if (rel && !rel.startsWith("..")) return rel.replace(/\\/g, "/");
    }
    return basename(filePath);
  };

  return new Promise<FastGrepResult>((resolve, reject) => {
    let settled = false;
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      fn();
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(rgPath, args, { stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)));
      return;
    }

    let stderr = "";
    let buffered = "";
    let skipToNewline = false;
    let matchCount = 0;
    let matchLimitReached = false;
    let linesTruncated = false;
    let aborted = false;
    let killedDueToLimit = false;
    const outputLines: string[] = [];

    const stopChild = (dueToLimit = false) => {
      if (child.killed) return;
      if (dueToLimit) killedDueToLimit = true;
      child.kill();
    };
    const onAbort = () => {
      aborted = true;
      stopChild();
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    const recordMatch = (rec: GrepRecord) => {
      if (matchLimitReached) return;
      matchCount++;
      const rel = formatPath(rec.filePath);
      const sanitized = rec.lineText.replace(/\r/g, "");
      const { text, wasTruncated } = truncateLine(sanitized);
      if (wasTruncated) linesTruncated = true;
      outputLines.push(`${rel}:${rec.lineNumber}: ${text}`);
      if (matchCount >= effectiveLimit) {
        matchLimitReached = true;
        stopChild(true);
      }
    };

    // Each rg record is `path\0line:text\n`. Parse the NUL first so a filename containing a
    // newline stays intact; only at EOF fall back to line-based records for a non-standard rg.
    const consumeBuffered = (final: boolean) => {
      for (;;) {
        if (matchLimitReached) return;
        const nul = buffered.indexOf("\0");
        if (nul !== -1) {
          const rawPathPrefix = (() => {
            let prefix = buffered.slice(0, nul);
            // A binary-file warning line has no NUL; strip it from the path that follows.
            for (;;) {
              const lastNl = prefix.lastIndexOf("\n");
              if (lastNl === -1) return prefix;
              const line = prefix.slice(0, lastNl);
              if (!/: (?:WARNING: stopped searching binary file|binary file matches)/.test(line)) return prefix;
              prefix = prefix.slice(lastNl + 1);
            }
          })();
          const nl = buffered.indexOf("\n", nul + 1);
          if (nl === -1) {
            if (!final) {
              // O5: a huge line (minified file/JSON) only ever shows its first 500 chars, so record it
              // as soon as the line is known to be long and skip the rest until the newline.
              if (buffered.length - nul < LONG_LINE) return;
              const rec = parseRecordParts(rawPathPrefix, buffered.slice(nul + 1));
              if (!rec || rec.lineText.replace(/\r/g, "").length <= GREP_MAX_LINE_LENGTH) return;
              buffered = "";
              skipToNewline = true;
              recordMatch(rec);
              return;
            }
            const rec = parseRecordParts(rawPathPrefix, buffered.slice(nul + 1));
            buffered = "";
            if (rec) recordMatch(rec);
            return;
          }
          const rec = parseRecordParts(rawPathPrefix, buffered.slice(nul + 1, nl));
          buffered = buffered.slice(nl + 1);
          if (rec) recordMatch(rec);
          continue;
        }
        if (!final) return;
        for (const line of buffered.split("\n")) {
          if (!line) continue;
          const rec = parseColonRecord(line);
          if (rec) recordMatch(rec);
          if (matchLimitReached) break;
        }
        buffered = "";
        return;
      }
    };

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (matchLimitReached) return;
      if (skipToNewline) {
        const nl = chunk.indexOf("\n");
        if (nl === -1) return;
        skipToNewline = false;
        chunk = chunk.slice(nl + 1);
      }
      buffered += chunk;
      consumeBuffered(false);
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderr += chunk.toString();
    });
    child.on("error", (error: Error) => {
      signal?.removeEventListener("abort", onAbort);
      settle(() => reject(new Error(`Failed to run ripgrep: ${error.message}`)));
    });
    child.on("close", (code: number | null) => {
      signal?.removeEventListener("abort", onAbort);
      if (aborted) {
        settle(() => reject(new Error("Operation aborted")));
        return;
      }
      if (!killedDueToLimit && code !== 0 && code !== 1) {
        const msg = stderr.trim() || `ripgrep exited with code ${code}`;
        settle(() => reject(new Error(msg)));
        return;
      }
      if (!matchLimitReached) consumeBuffered(true);
      if (matchCount === 0) {
        settle(() => resolve({ content: [{ type: "text", text: "No matches found" }], details: undefined }));
        return;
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
      if (notices.length > 0) output += `\n\n[${notices.join(". ")}]`;
      settle(() =>
        resolve({
          content: [{ type: "text", text: output }],
          details: Object.keys(details).length > 0 ? details : undefined,
        }),
      );
    });
  });
}
