import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildShellEnv } from "../src/bg-shell";
import { clearRtkRewriteCache, createRtkRewriteExtension, rewriteBashCommand, rtkEnabled } from "../src/rtk";

const tempDirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

const posixTest = process.platform === "win32" ? test.skip : test;

function fakeRtk(): { path: string; calls: string } {
  const dir = tempDir("freepi-rtk-");
  const calls = join(dir, "calls.log");
  const path = join(dir, "rtk");
  writeFileSync(
    path,
    `${[
      "#!/bin/sh",
      `printf '%s\\n' "$*" >> ${JSON.stringify(calls)}`,
      'if [ "$1" = "rewrite" ]; then',
      "  shift",
      '[ "$1" = "--" ] && shift',
      '  case "$1" in',
      '    "git status") printf "rtk git status\\n"; exit 0 ;;',
      '    "advisory") printf "rtk cargo test\\n"; exit 3 ;;',
      '    "slow") sleep 5; exit 0 ;;',
      '    "unsupported") exit 1 ;;',
      "  esac",
      "fi",
      "exit 1",
    ].join("\n")}\n`,
  );
  chmodSync(path, 0o755);
  return { path, calls };
}

describe("RTK command rewriting", () => {
  test("environment opt-outs disable RTK", () => {
    expect(rtkEnabled({})).toBe(true);
    expect(rtkEnabled({ RTK_DISABLED: "1" })).toBe(false);
    expect(rtkEnabled({ FREEPI_RTK: "0" })).toBe(false);
    expect(rtkEnabled({ FREEPI_RTK: "off" })).toBe(false);
    expect(rtkEnabled({ FREEPI_RTK: "1" })).toBe(true);
  });

  posixTest("rewrites supported commands, accepts advisory exit 3, fails open and caches", async () => {
    const { path, calls } = fakeRtk();
    clearRtkRewriteCache();
    expect(await rewriteBashCommand("git status", { rtkPath: path })).toBe("rtk git status");
    expect(await rewriteBashCommand("git status", { rtkPath: path })).toBe("rtk git status");
    expect(readFileSync(calls, "utf8").trim().split("\n")).toHaveLength(1);
    expect(await rewriteBashCommand("advisory", { rtkPath: path })).toBe("rtk cargo test");
    expect(await rewriteBashCommand("unsupported", { rtkPath: path })).toBeUndefined();
    expect(await rewriteBashCommand("rtk git status", { rtkPath: path })).toBeUndefined();
    expect(await rewriteBashCommand("cat <<EOF\nhi\nEOF", { rtkPath: path })).toBeUndefined();
  });

  posixTest("times out a hung rtk and returns undefined", async () => {
    const { path } = fakeRtk();
    clearRtkRewriteCache();
    const started = performance.now();
    expect(await rewriteBashCommand("slow", { rtkPath: path, timeoutMs: 50 })).toBeUndefined();
    expect(performance.now() - started).toBeLessThan(1500);
  });

  posixTest("tool_call handler mutates bash input in place and ignores other tools", async () => {
    const { path } = fakeRtk();
    let handler: ((event: unknown, ctx: unknown) => Promise<unknown>) | undefined;
    const pi = {
      on: (name: string, fn: (event: unknown, ctx: unknown) => Promise<unknown>) => {
        if (name === "tool_call") handler = fn;
      },
    };
    (createRtkRewriteExtension({ rtkPath: path }) as { factory: (p: never) => void }).factory(pi as never);
    expect(handler).toBeDefined();
    const event = { toolName: "bash", input: { command: "git status" } };
    await handler!(event, {});
    expect(event.input.command).toBe("rtk git status");
    const readEvent = { toolName: "read", input: { path: "x" } };
    await handler!(readEvent, {});
    expect(readEvent.input).toEqual({ path: "x" });
  });

  test("background shell PATH includes the managed tools dir (rtk/rg/fd)", () => {
    const agentDir = tempDir("freepi-rtk-env-");
    const previous = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
      const env = buildShellEnv();
      const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH";
      const first = (env[pathKey] ?? "").split(process.platform === "win32" ? ";" : ":")[0];
      expect(first).toBe(join(agentDir, "bin"));
    } finally {
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
    }
  });

  test("extension is a no-op when no rtk binary is configured", () => {
    let registered = 0;
    const pi = {
      on: () => {
        registered++;
      },
    };
    (createRtkRewriteExtension({ disabled: true }) as { factory: (p: never) => void }).factory(pi as never);
    expect(registered).toBe(0);
  });
});
