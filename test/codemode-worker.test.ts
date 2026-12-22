import { afterAll, describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CodemodeSandbox, loadQuickJSWasm } from "@earendil-works/pi-codemode";
import { buildCodemodeWorker } from "../scripts/build-runtime";

const PKG_DIR = join(import.meta.dir, "..");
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

describe("codemode runtime packaging", () => {
  test("self-contained worker executes QuickJS scripts with the shipped wasm", async () => {
    const runtimeDir = tempDir("freepi-codemode-runtime-");
    const workerPath = join(runtimeDir, "codemode-worker.js");
    const wasmPath = join(runtimeDir, "quickjs.wasm");
    await buildCodemodeWorker(PKG_DIR, workerPath);
    const quickJsSource = join(PKG_DIR, "node_modules", "quickjs-wasi", "quickjs.wasm");
    if (!existsSync(quickJsSource)) throw new Error(`quickjs.wasm missing at ${quickJsSource}`);
    copyFileSync(quickJsSource, wasmPath);

    const workerSource = readFileSync(workerPath, "utf8");
    expect(workerSource).not.toMatch(/import\.meta|(?:from|import)\s+["']\.{1,2}\//);
    const workerDataUrl = new URL(
      `data:text/javascript;base64,${Buffer.from(workerSource, "utf8").toString("base64")}`,
    );
    const sandbox = new CodemodeSandbox({
      wasm: loadQuickJSWasm(wasmPath),
      workerUrl: workerDataUrl,
    });
    try {
      const result = await sandbox.execute("text(40 + 2); return 'ok';");
      if (!result.ok) throw new Error(`codemode failed: ${JSON.stringify(result.error)}`);
      expect(result.value).toBe("ok");
      expect(result.output).toEqual([{ type: "text", text: "42" }]);
    } finally {
      await sandbox.close();
    }
  });

  test("patched SDK config prefers the runtime quickjs wasm and codemode worker", async () => {
    const runtimeDir = tempDir("freepi-codemode-config-");
    mkdirSync(runtimeDir, { recursive: true });
    writeFileSync(join(runtimeDir, "quickjs.wasm"), "wasm");
    writeFileSync(join(runtimeDir, "codemode-worker.js"), "// worker\n");
    const piEntry = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
    const configUrl = pathToFileURL(join(dirname(piEntry), "config.js")).href;
    const scriptPath = join(runtimeDir, "check.mjs");
    writeFileSync(
      scriptPath,
      `const config = await import(${JSON.stringify(configUrl)});\n` +
        `console.log(JSON.stringify({ wasm: config.getQuickJSWasmPath(), worker: String(config.getCodemodeWorkerSpecifier()) }));\n`,
    );
    const proc = Bun.spawnSync([process.execPath, scriptPath], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, PI_PACKAGE_DIR: runtimeDir },
    });
    expect(proc.stderr.toString()).toBe("");
    expect(proc.exitCode).toBe(0);
    const loaded = JSON.parse(proc.stdout.toString()) as { wasm: string; worker: string };
    expect(loaded.wasm).toBe(join(runtimeDir, "quickjs.wasm"));
    expect(loaded.worker.startsWith("data:text/javascript;base64,")).toBe(true);
    expect(Buffer.from(loaded.worker.split(",")[1]!, "base64").toString("utf8")).toBe("// worker\n");
  });

  test("patched SDK config throws an explicit error when the runtime worker is missing", async () => {
    const runtimeDir = tempDir("freepi-codemode-config-missing-");
    writeFileSync(join(runtimeDir, "quickjs.wasm"), "wasm");
    const piEntry = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
    const configUrl = pathToFileURL(join(dirname(piEntry), "config.js")).href;
    const scriptPath = join(runtimeDir, "check.mjs");
    writeFileSync(
      scriptPath,
      `const config = await import(${JSON.stringify(configUrl)});\nconsole.log(String(config.getCodemodeWorkerSpecifier()));\n`,
    );
    const proc = Bun.spawnSync([process.execPath, scriptPath], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, PI_PACKAGE_DIR: runtimeDir },
    });
    expect(proc.exitCode).not.toBe(0);
    expect(proc.stderr.toString()).toContain("runtime asset codemode-worker.js missing");
  });
});
