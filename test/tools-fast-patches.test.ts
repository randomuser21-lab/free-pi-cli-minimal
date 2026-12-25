import { afterAll, describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { patchLsDirents, patchStreamingRead } from "../scripts/patch-sdk";

const PKG_DIR = join(import.meta.dir, "..");
const SDK_DIST = join(PKG_DIR, "node_modules/@earendil-works/pi-coding-agent/dist");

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

let loadedPromise: Promise<{ readMod: any; lsMod: any; piDist: string }> | null = null;
function loadPatchedTools() {
  if (loadedPromise) return loadedPromise;
  loadedPromise = (async () => {
    const root = tempDir("freepi-tools-fast-");
    const piDist = join(root, "pi-dist");
    cpSync(SDK_DIST, piDist, { recursive: true });
    writeFileSync(join(root, "package.json"), JSON.stringify({ type: "module" }));
    symlinkSync(join(PKG_DIR, "node_modules"), join(root, "node_modules"), "dir");
    patchStreamingRead(piDist);
    patchLsDirents(piDist);
    const readMod = await import(pathToFileURL(join(piDist, "core", "tools", "read.js")).href);
    const lsMod = await import(pathToFileURL(join(piDist, "core", "tools", "ls.js")).href);
    return { readMod, lsMod, piDist };
  })();
  return loadedPromise;
}

const ctx = (cwd: string) => ({ cwd });
const callTool = (tool: any, params: any, cwd: string) =>
  tool.execute("test", params, undefined, undefined, ctx(cwd) as never);

describe("bash child-process grace patch", () => {
  test("a destroyed, paused stream no longer blocks the post-exit grace timer", async () => {
    const childProcessPath = join(PKG_DIR, "node_modules/@earendil-works/pi-coding-agent/dist/utils/child-process.js");
    const { waitForChildProcess } = await import(pathToFileURL(childProcessPath).href);
    const { EventEmitter } = await import("node:events");
    const child = new EventEmitter() as any;
    const makeStream = (state: { destroyed: boolean; paused: boolean }) => ({
      get destroyed() {
        return state.destroyed;
      },
      get readableEnded() {
        return state.destroyed;
      },
      isPaused: () => state.paused,
      once() {},
      on() {},
      removeListener() {},
      destroy() {
        state.destroyed = true;
      },
    });
    child.stdout = makeStream({ destroyed: false, paused: false });
    child.stderr = makeStream({ destroyed: true, paused: true });
    const started = Date.now();
    const promise = waitForChildProcess(child);
    child.emit("exit", 0);
    const result = await Promise.race([
      promise,
      new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 600)),
    ]);
    expect(result).toBe(0);
    expect(Date.now() - started).toBeGreaterThanOrEqual(80);
  });
});

describe("fast read/ls SDK patches", () => {
  test("patches are idempotent", async () => {
    const { piDist } = await loadPatchedTools();
    const readPath = join(piDist, "core", "tools", "read.js");
    const lsPath = join(piDist, "core", "tools", "ls.js");
    const readBefore = readFileSync(readPath, "utf8");
    const lsBefore = readFileSync(lsPath, "utf8");
    patchStreamingRead(piDist);
    patchLsDirents(piDist);
    expect(readFileSync(readPath, "utf8")).toBe(readBefore);
    expect(readFileSync(lsPath, "utf8")).toBe(lsBefore);
  });

  test("read stops early on a large file and keeps the window output", async () => {
    const { readMod } = await loadPatchedTools();
    const read = readMod.createReadToolDefinition("/tmp");
    const dir = tempDir("freepi-read-big-");
    const file = join(dir, "big.txt");
    // Slightly over the 8 MiB streaming threshold.
    const lines = Array.from({ length: 9000 }, (_, i) => `line-${i}-${"x".repeat(1000)}`);
    writeFileSync(file, `${lines.join("\n")}\n`);

    const windowed = await callTool(read, { path: file, offset: 11, limit: 5 }, dir);
    const text = windowed.content[0].text;
    expect(text).toContain(lines.slice(10, 15).join("\n"));
    expect(text).toContain("[More lines in file. Use offset=16 to continue.]");
    expect(text).not.toContain("more lines in file");

    const noLimit = await callTool(read, { path: file }, dir);
    const noLimitText = noLimit.content[0].text;
    expect(noLimitText).toContain("line-0-");
    expect(noLimitText).toContain("24.0KB limit");
    expect(noLimitText).toContain("Use offset=");
    expect(noLimit.structuredContent).toContain("line-0-");
  });

  test("read keeps exact totals and offset errors when the stream reaches EOF", async () => {
    const { readMod } = await loadPatchedTools();
    const read = readMod.createReadToolDefinition("/tmp");
    const dir = tempDir("freepi-read-eof-");
    const file = join(dir, "tail.txt");
    const lines = Array.from({ length: 8500 }, (_, i) => `row-${i}-${"y".repeat(1000)}`);
    writeFileSync(file, `${lines.join("\n")}\n`);

    const nearEnd = await callTool(read, { path: file, offset: 8498, limit: 10 }, dir);
    const nearText = nearEnd.content[0].text;
    // lines are 0-based 8497..8499 plus the trailing empty line after the final newline.
    expect(nearText).toContain(lines[8497]!);
    expect(nearText).toContain(lines[8499]!);
    expect(nearText).not.toContain("Use offset=");

    await expect(callTool(read, { path: file, offset: 20000, limit: 5 }, dir)).rejects.toThrow(
      "Offset 20000 is beyond end of file (8501 lines total)",
    );
  });

  test("read offset windows reuse cached checkpoints and refresh after the file changes", async () => {
    const { readMod } = await loadPatchedTools();
    const read = readMod.createReadToolDefinition("/tmp");
    const dir = tempDir("freepi-read-cache-");
    const file = join(dir, "big.txt");
    const lines = Array.from({ length: 9000 }, (_, i) => `row-${i}-${"w".repeat(1000)}`);
    writeFileSync(file, `${lines.join("\n")}\n`);

    const first = await callTool(read, { path: file, offset: 8001, limit: 3 }, dir);
    const second = await callTool(read, { path: file, offset: 8001, limit: 3 }, dir);
    expect(second.content[0].text).toBe(first.content[0].text);
    expect(first.content[0].text).toContain(lines[8000]!);
    expect(first.content[0].text).toContain(lines[8002]!);

    const changed = lines.map((line, i) => (i === 8000 ? `${line}-changed-longer` : line));
    writeFileSync(file, `${changed.join("\n")}\n`);
    const after = await callTool(read, { path: file, offset: 8001, limit: 3 }, dir);
    expect(after.content[0].text).toContain(`${lines[8000]!}-changed-longer`);
    expect(after.content[0].text).not.toBe(first.content[0].text);
  });

  test("read bounds memory and reports exact size for a huge single line", async () => {
    const { readMod } = await loadPatchedTools();
    const read = readMod.createReadToolDefinition("/tmp");
    const dir = tempDir("freepi-read-giant-");
    const file = join(dir, "giant.txt");
    const giant = "z".repeat(9 * 1024 * 1024);
    writeFileSync(file, `first\n${giant}\nlast\n`);

    const res = await callTool(read, { path: file, offset: 2, limit: 1 }, dir);
    const text = res.content[0].text;
    expect(text).toContain("[Line 2 is 9.0MB, exceeds 24.0KB limit. Use bash: sed -n '2p'");
    expect(text).toContain("| head -c 24576]");
    expect(res.details?.truncation?.firstLineExceedsLimit).toBe(true);
  });

  test("read keeps line truncation details when limit exceeds the default max lines", async () => {
    const { readMod } = await loadPatchedTools();
    const read = readMod.createReadToolDefinition("/tmp");
    const dir = tempDir("freepi-read-many-lines-");
    const file = join(dir, "many.txt");
    // > 8 MiB with short lines, so byte truncation never fires.
    writeFileSync(file, "a\n".repeat(4 * 1024 * 1024 + 16));

    for (const params of [{ path: file, limit: 5000 }, { path: file }]) {
      const res = await callTool(read, params, dir);
      const text = res.content[0].text;
      expect(text).toContain("[Showing lines 1-2000. Use offset=2001 to continue.]");
      expect(text).not.toContain("24.0KB limit");
      expect(res.details?.truncation?.truncated).toBe(true);
      expect(res.details?.truncation?.truncatedBy).toBe("lines");
      expect(res.details?.truncation?.outputLines).toBe(2000);
    }
  });

  test("ls uses dirents for local dirs and still follows symlinks", async () => {
    const { lsMod } = await loadPatchedTools();
    const ls = lsMod.createLsToolDefinition("/tmp");
    const dir = tempDir("freepi-ls-");
    mkdirSync(join(dir, "sub"));
    mkdirSync(join(dir, "Zdir"));
    writeFileSync(join(dir, "b.txt"), "");
    writeFileSync(join(dir, "A.txt"), "");
    symlinkSync(join(dir, "sub"), join(dir, "link-to-dir"));
    symlinkSync(join(dir, "b.txt"), join(dir, "link-to-file"));
    symlinkSync(join(dir, "missing"), join(dir, "broken-link"));

    const res = await callTool(ls, { path: dir }, dir);
    expect(res.content[0].text).toBe("A.txt\nb.txt\nlink-to-dir/\nlink-to-file\nsub/\nZdir/");
  });

  test("ls keeps the custom operations path unchanged", async () => {
    const { lsMod } = await loadPatchedTools();
    const stats: string[] = [];
    const ls = lsMod.createLsToolDefinition("/tmp", {
      operations: {
        exists: () => true,
        readdir: () => ["file", "dir"],
        stat: (p: string) => {
          stats.push(p);
          return { isDirectory: () => p === "/tmp/remote" || p.endsWith("/dir") };
        },
      },
    });
    const res = await callTool(ls, { path: "remote" }, "/tmp");
    expect(res.content[0].text).toBe("dir/\nfile");
    expect(stats).toContain("/tmp/remote");
    expect(stats).toContain("/tmp/remote/file");
    expect(stats).toContain("/tmp/remote/dir");
  });
});

describe("temp-file error handling patch", () => {
  test("closeTempFile rejects quickly when the temp-file stream failed", async () => {
    const outputPath = join(
      PKG_DIR,
      "node_modules/@earendil-works/pi-coding-agent/dist/core/tools/output-accumulator.js",
    );
    const { OutputAccumulator } = await import(pathToFileURL(outputPath).href);
    const badTmp = join(tempDir("freepi-bad-tmp-"), "missing");
    const previousTmpdir = process.env.TMPDIR;
    process.env.TMPDIR = badTmp;
    try {
      const acc = new OutputAccumulator({ maxBytes: 16, maxLines: 1, tempFilePrefix: "freepi-test" });
      acc.append(Buffer.from("x".repeat(200)));
      acc.finish();
      const outcome = await Promise.race([
        acc.closeTempFile().then(
          () => "resolved",
          () => "rejected",
        ),
        new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 1000)),
      ]);
      expect(outcome).toBe("rejected");
    } finally {
      if (previousTmpdir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previousTmpdir;
    }
  });
});
