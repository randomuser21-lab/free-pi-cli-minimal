import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fastGrepExecute } from "../src/fast-grep";
import { resolveManagedToolPath } from "../src/managed-tools";

const origAgentDir = process.env.PI_CODING_AGENT_DIR;

function withFakeRg(run: (agentDir: string, cwd: string) => Promise<void>, script = fakeScript()): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "fast-grep-"));
  const agentDir = join(root, "agent");
  const cwd = join(root, "project");
  mkdirSync(join(agentDir, "bin"), { recursive: true });
  mkdirSync(cwd, { recursive: true });
  const bin = join(agentDir, "bin", process.platform === "win32" ? "rg.exe" : "rg");
  writeFileSync(bin, script);
  if (process.platform !== "win32") chmodSync(bin, 0o755);
  process.env.PI_CODING_AGENT_DIR = agentDir;
  return run(agentDir, cwd).finally(() => {
    if (origAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = origAgentDir;
    rmSync(root, { recursive: true, force: true });
  });
}

function fakeScript(): string {
  return `#!/usr/bin/env node
const args = process.argv.slice(2);
const sep = args.indexOf("--");
const pattern = args[sep + 1];
const searchPath = args[sep + 2];
const base = searchPath.replace(/[\\\\/]+$/, "");
const out = (s) => process.stdout.write(s + "\\n");
if (pattern === "none") process.exit(1);
if (pattern === "err") { process.stderr.write("rg failed\\n"); process.exit(2); }
if (pattern === "long") { out(base + "/a.txt\\0" + "1:" + "x".repeat(600)); process.exit(0); }
if (pattern === "newline") { out(base + "/new\\nline.txt\\0" + "1:match newline"); process.exit(0); }
if (pattern === "many") {
  for (let i = 1; i <= 5; i++) out(base + "/a.txt\\0" + i + ":match " + i);
  process.exit(0);
}
if (pattern === "huge") {
  process.stdout.write(base + "/a.txt\\0" + "1:" + "x".repeat(200000) + "\\n", () => process.exit(0));
} else if (pattern === "big") {
  let pending = 1;
  const line = "y".repeat(600);
  const writeNext = () => {
    while (pending <= 400) {
      pending++;
      if (!process.stdout.write(base + "/a.txt\\0" + (pending - 1) + ":" + line + "\\n")) {
        process.stdout.once("drain", writeNext);
        return;
      }
    }
    process.exit(0);
  };
  writeNext();
} else {
  const line = args.includes("--fixed-strings") ? "literal \\"foo\\"" : args.includes("--ignore-case") ? "upper FOO" : "match foo";
  out(base + "/a.txt\\0" + (args.includes("--ignore-case") ? "2:" : "1:") + line);
}
`;
}

describe("fast grep execution", () => {
  test("parses NUL-separated matches, relative paths and flags", async () => {
    await withFakeRg(async (_agentDir, cwd) => {
      const res = (await fastGrepExecute(cwd, { pattern: "foo" }, undefined, { cwd }, async () => ({
        fallback: true,
      }))) as {
        content: Array<{ text: string }>;
        details?: unknown;
      };
      expect(res.content[0]!.text).toBe("a.txt:1: match foo");
      expect(res.details).toBeUndefined();

      const newline = (await fastGrepExecute(cwd, { pattern: "newline" }, undefined, { cwd }, async () => ({
        fallback: true,
      }))) as {
        content: Array<{ text: string }>;
      };
      expect(newline.content[0]!.text).toBe("new\nline.txt:1: match newline");

      const insensitive = (await fastGrepExecute(
        cwd,
        { pattern: "foo", ignoreCase: true, literal: true },
        undefined,
        { cwd },
        async () => ({ fallback: true }),
      )) as { content: Array<{ text: string }> };
      expect(insensitive.content[0]!.text).toBe('a.txt:2: literal "foo"');
    });
  });

  test("stops at the limit and reports truncation details", async () => {
    await withFakeRg(async (_agentDir, cwd) => {
      const many = (await fastGrepExecute(cwd, { pattern: "many", limit: 2 }, undefined, { cwd }, async () => ({
        fallback: true,
      }))) as {
        content: Array<{ text: string }>;
        details?: Record<string, unknown>;
      };
      expect(many.content[0]!.text).toBe(
        "a.txt:1: match 1\na.txt:2: match 2\n\n[2 matches limit reached. Use limit=4 for more, or refine pattern]",
      );
      expect(many.details?.matchLimitReached).toBe(2);

      const long = (await fastGrepExecute(cwd, { pattern: "long" }, undefined, { cwd }, async () => ({
        fallback: true,
      }))) as {
        content: Array<{ text: string }>;
        details?: Record<string, unknown>;
      };
      expect(long.content[0]!.text).toContain("... [truncated]");
      expect(long.content[0]!.text).toContain("Some lines truncated to 500 chars");
      expect(long.details?.linesTruncated).toBe(true);
    });
  });

  test("handles huge lines in bounded time and strips the duplicated truncation content", async () => {
    await withFakeRg(async (_agentDir, cwd) => {
      const huge = (await fastGrepExecute(cwd, { pattern: "huge" }, undefined, { cwd }, async () => ({
        fallback: true,
      }))) as { content: Array<{ text: string }>; details?: Record<string, unknown> };
      expect(huge.content[0]!.text).toContain(`a.txt:1: ${"x".repeat(500)}... [truncated]`);
      expect(huge.content[0]!.text.length).toBeLessThan(1000);
      expect(huge.details?.linesTruncated).toBe(true);

      const big = (await fastGrepExecute(cwd, { pattern: "big" }, undefined, { cwd }, async () => ({
        fallback: true,
      }))) as { content: Array<{ text: string }>; details?: { truncation?: Record<string, unknown> } };
      expect(big.content[0]!.text).toContain("50.0KB limit reached");
      const truncation = big.details?.truncation;
      expect(truncation?.truncated).toBe(true);
      expect(truncation?.totalBytes).toBeGreaterThan(50 * 1024);
      expect(truncation).not.toHaveProperty("content");
    });
  });

  test("handles no matches, errors, abort and missing paths", async () => {
    await withFakeRg(async (_agentDir, cwd) => {
      const none = (await fastGrepExecute(cwd, { pattern: "none" }, undefined, { cwd }, async () => ({
        fallback: true,
      }))) as {
        content: Array<{ text: string }>;
        details?: unknown;
      };
      expect(none.content[0]!.text).toBe("No matches found");
      expect(none.details).toBeUndefined();

      await expect(
        fastGrepExecute(cwd, { pattern: "err" }, undefined, { cwd }, async () => ({ fallback: true })),
      ).rejects.toThrow("rg failed");
      await expect(
        fastGrepExecute(cwd, { pattern: "foo" }, AbortSignal.abort(), { cwd }, async () => ({ fallback: true })),
      ).rejects.toThrow("Operation aborted");
      await expect(
        fastGrepExecute(cwd, { pattern: "foo", path: "missing-dir" }, undefined, { cwd }, async () => ({
          fallback: true,
        })),
      ).rejects.toThrow("Path not found:");
    });
  });

  test("delegates context searches to the original implementation", async () => {
    let called = 0;
    const res = await fastGrepExecute(".", { pattern: "foo", context: 1 }, undefined, { cwd: "." }, async () => {
      called++;
      return { content: [{ type: "text", text: "fallback" }] };
    });
    expect(called).toBe(1);
    expect(res).toEqual({ content: [{ type: "text", text: "fallback" }] });
  });

  test("resolves managed tools from the agent bin first", () => {
    const root = mkdtempSync(join(tmpdir(), "managed-resolve-"));
    try {
      const bin = join(root, "bin");
      mkdirSync(bin, { recursive: true });
      const file = join(bin, process.platform === "win32" ? "rg.exe" : "rg");
      writeFileSync(file, "x");
      if (process.platform !== "win32") chmodSync(file, 0o755);
      expect(resolveManagedToolPath("rg", { agentDir: root, envPath: "", platform: process.platform })).toBe(file);
      expect(resolveManagedToolPath("fd", { agentDir: root, envPath: "", platform: process.platform })).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
