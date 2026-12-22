import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { ShellSandbox, TakenRun } from "../src/shell-sandbox";
import { aliasArgs, createToolAliasesExtension, normalizeShellPath } from "../src/tool-aliases";

describe("tool argument aliases", () => {
  const bash = (a: unknown) => aliasArgs(a, "command", ["cmd"]);
  const read = (a: unknown) => aliasArgs(a, "path", ["file", "file_path"]);

  test("bash: cmd becomes command", () => {
    expect(bash({ cmd: "ls" })).toEqual({ command: "ls" });
  });
  test("bash: an existing command wins and is untouched", () => {
    const a = { command: "a", cmd: "b" };
    expect(bash(a)).toBe(a);
  });
  test("unrelated keys are untouched", () => {
    expect(bash({ cmd: "ls", timeout: 5 })).toEqual({ command: "ls", timeout: 5 });
    const a = { timeout: 5 };
    expect(bash(a)).toBe(a);
  });
  test("read: file and file_path become path", () => {
    expect(read({ file: "a" })).toEqual({ path: "a" });
    expect(read({ file_path: "a", limit: 3 })).toEqual({ path: "a", limit: 3 });
  });
  test("non-objects pass through", () => {
    expect(bash(undefined)).toBeUndefined();
  });
});

describe("session settings reach the re-registered tools", () => {
  function register(settings: Record<string, unknown>) {
    const tools: Record<string, any> = {};
    let calls = 0;
    const pi = {
      registerTool: (t: any) => (tools[t.name] = t),
      getSettings: () => {
        calls++;
        return settings;
      },
      on: () => {},
    };
    (createToolAliasesExtension() as { factory: (p: never) => void }).factory(pi as never);
    return { tools, calls: () => calls };
  }

  test("settings are read at call time, not in the factory", async () => {
    const { tools, calls } = register({ shellCommandPrefix: "echo PFX_MARK" });
    expect(calls()).toBe(0);
    const res = await tools.bash.execute("id", { command: "echo body" }, undefined, undefined, {
      cwd: process.cwd(),
      model: undefined,
      sessionManager: { getSessionId: () => "s", getSessionFile: () => undefined },
    });
    expect(calls()).toBeGreaterThan(0);
    const text = JSON.stringify(res.content);
    expect(text).toContain("PFX_MARK");
    expect(text).toContain("body");
  });
});

describe("normalizeShellPath (mirrors pi's normalizePath for shellPath)", () => {
  test("expands ~ and ~/x", () => {
    expect(normalizeShellPath("~", "/home/u")).toBe("/home/u");
    expect(normalizeShellPath("~/x", "/home/u")).toBe(join("/home/u", "x"));
  });
  test("file:// URLs become paths", () => {
    const abs = join(tmpdir(), "bash");
    expect(normalizeShellPath(pathToFileURL(abs).href, "/h")).toBe(abs);
  });
});

describe("bash and the hive shell sandbox", () => {
  const dir = mkdtempSync(join(tmpdir(), "tool-aliases-sbx-"));
  const ctx = {
    cwd: dir,
    model: undefined,
    sessionManager: { getSessionId: () => "s", getSessionFile: () => undefined },
  };
  // A shell that announces itself, then runs the command with bash.
  const settingsShell = join(dir, "settings-shell.sh");
  writeFileSync(settingsShell, '#!/bin/bash\necho SETTINGS-SHELL\nexec /bin/bash "$@"\n');
  chmodSync(settingsShell, 0o755);

  function bashWith(enabled: boolean, taken: TakenRun) {
    const takes: string[] = [];
    const sandbox = {
      enabled,
      capability: () => ({ supported: true }),
      prepare: () => ({ ready: true }),
      mark: () => undefined,
      discard: () => undefined,
      take: (id: string) => {
        takes.push(id);
        return taken;
      },
    } as unknown as ShellSandbox;
    const tools: Record<string, any> = {};
    const pi = {
      registerTool: (t: any) => (tools[t.name] = t),
      getSettings: () => ({ shellPath: settingsShell }),
      on: () => {},
    };
    (createToolAliasesExtension({ sandbox }) as { factory: (p: never) => void }).factory(pi as never);
    return { bash: tools.bash, takes };
  }
  const run = (b: any, command: string) => b.execute("call-1", { command }, undefined, undefined, ctx);

  test("sandboxed: the sandbox's shell and spawn hook run the command, and finish() is called afterwards", async () => {
    let finished = 0;
    const hook = (c: { command: string; cwd: string; env: NodeJS.ProcessEnv }) => ({
      ...c,
      command: `echo VIA-HOOK; ${c.command}`,
    });
    const { bash, takes } = bashWith(true, {
      mode: "sandboxed",
      shell: "/bin/bash",
      hook,
      finish: () => void finished++,
    });
    const text = JSON.stringify((await run(bash, "echo BODY")).content);
    expect(takes).toEqual(["call-1"]);
    expect(text).toContain("VIA-HOOK");
    expect(text).toContain("BODY");
    expect(text).not.toContain("SETTINGS-SHELL"); // the settings shellPath is not used for a sandboxed call
    expect(finished).toBe(1);
  });

  test("sandboxed: finish() still runs when the command fails to start", async () => {
    let finished = 0;
    const hook = () => {
      throw new Error("spawn refused");
    };
    const { bash } = bashWith(true, { mode: "sandboxed", shell: "/bin/bash", hook, finish: () => void finished++ });
    await expect(run(bash, "echo BODY")).rejects.toThrow("spawn refused");
    expect(finished).toBe(1);
  });

  test("unsandboxed: runs plainly with the settings shellPath", async () => {
    const { bash } = bashWith(true, { mode: "unsandboxed" });
    const text = JSON.stringify((await run(bash, "echo BODY")).content);
    expect(text).toContain("SETTINGS-SHELL");
    expect(text).toContain("BODY");
  });

  test("no recorded mode while the sandbox is enabled: the call fails and nothing runs", async () => {
    const marker = join(dir, "must-not-exist");
    const { bash } = bashWith(true, { mode: "none" });
    await expect(run(bash, `touch ${marker}`)).rejects.toThrow(/no approval was recorded/);
    expect(existsSync(marker)).toBe(false);
  });

  test("not enabled (an untainted session): runs plainly and never consults the sandbox", async () => {
    const { bash, takes } = bashWith(false, { mode: "none" });
    const text = JSON.stringify((await run(bash, "echo BODY")).content);
    expect(text).toContain("BODY");
    expect(text).toContain("SETTINGS-SHELL");
    expect(takes).toEqual([]);
  });
});
