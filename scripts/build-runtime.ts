// Shared runtime asset preparer for the compiled installer and the bundled Node dist.
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { SKILL_HELPERS } from "../src/skill-helper-files";

function logsText(logs: readonly unknown[]): string {
  return logs.map((log) => String(log)).join("\n");
}

export async function buildCodemodeWorker(root: string, outfile: string): Promise<void> {
  const workerEntry = join(
    root,
    "node_modules",
    "@earendil-works",
    "pi-coding-agent",
    "dist",
    "extensions",
    "codemode",
    "worker.js",
  );
  if (!existsSync(workerEntry)) throw new Error(`codemode worker entry not found: ${workerEntry}`);
  const workDir = mkdtempSync(join(tmpdir(), "freepi-codemode-worker-"));
  try {
    const result = await Bun.build({
      entrypoints: [workerEntry],
      outdir: workDir,
      target: "node",
      format: "esm",
      minify: true,
    });
    if (!result.success) throw new Error(`codemode worker build failed:\n${logsText(result.logs)}`);
    if (result.outputs.length !== 1)
      throw new Error(`codemode worker build must emit exactly one JS chunk, got ${result.outputs.length}`);
    const output = result.outputs[0]!;
    if (basename(output.path) !== "worker.js")
      throw new Error(`codemode worker build emitted unexpected output ${basename(output.path)}`);
    const source = readFileSync(output.path, "utf8");
    if (/import\.meta|(?:from|import)\s+["']\.{1,2}\//.test(source))
      throw new Error("codemode worker bundle is not self-contained (import.meta or relative import)");
    mkdirSync(dirname(outfile), { recursive: true });
    copyFileSync(output.path, outfile);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

/** Copies the pi SDK's disk assets and embedded-wasm companions into one runtime directory. */
export async function copyRuntimeAssets(root: string, runtimeDir: string): Promise<void> {
  const staging = `${runtimeDir}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
  rmSync(staging, { recursive: true, force: true });
  try {
    await copyRuntimeAssetsInto(root, staging);
    rmSync(runtimeDir, { recursive: true, force: true });
    renameSync(staging, runtimeDir);
  } catch (err) {
    rmSync(staging, { recursive: true, force: true });
    throw err;
  }
}

async function copyRuntimeAssetsInto(root: string, runtimeDir: string): Promise<void> {
  const piPkg = join(root, "node_modules", "@earendil-works", "pi-coding-agent");
  const piDist = join(piPkg, "dist");
  mkdirSync(runtimeDir, { recursive: true });

  mkdirSync(join(runtimeDir, "theme"), { recursive: true });
  copyFileSync(join(piDist, "modes", "interactive", "theme", "dark.json"), join(runtimeDir, "theme", "dark.json"));

  const assetsDir = join(piDist, "modes", "interactive", "assets");
  if (existsSync(assetsDir)) {
    cpSync(assetsDir, join(runtimeDir, "assets"), { recursive: true });
  }
  const exportDir = join(piDist, "core", "export-html");
  if (existsSync(exportDir)) {
    cpSync(exportDir, join(runtimeDir, "export-html"), { recursive: true });
  }
  for (const rel of ["package.json", "README.md", "CHANGELOG.md"]) {
    const src = join(piPkg, rel);
    if (existsSync(src)) copyFileSync(src, join(runtimeDir, rel));
  }
  // `/changelog` reads the runtime CHANGELOG.md; show this fork's changelog, not upstream pi's.
  const repoChangelog = join(root, "CHANGELOG.md");
  if (existsSync(repoChangelog)) copyFileSync(repoChangelog, join(runtimeDir, "CHANGELOG.md"));
  for (const dir of ["docs", "examples"]) {
    const src = join(piPkg, dir);
    if (existsSync(src)) cpSync(src, join(runtimeDir, dir), { recursive: true });
  }

  // D5: provider model catalogs live as JSON files read lazily at runtime.
  const providerData = join(root, "node_modules", "@earendil-works", "pi-ai", "dist", "providers", "data");
  if (!existsSync(providerData)) throw new Error(`provider model data not found: ${providerData}`);
  const runtimeData = join(runtimeDir, "providers-data");
  mkdirSync(runtimeData, { recursive: true });
  for (const name of readdirSync(providerData)) {
    if (!name.endsWith(".json")) continue;
    copyFileSync(join(providerData, name), join(runtimeData, name));
  }

  const quickJsWasm = join(root, "node_modules", "quickjs-wasi", "quickjs.wasm");
  if (!existsSync(quickJsWasm)) throw new Error(`quickjs wasm not found: ${quickJsWasm}`);
  copyFileSync(quickJsWasm, join(runtimeDir, "quickjs.wasm"));

  const photonWasm = join(root, "node_modules", "@silvia-odwyer", "photon-node", "photon_rs_bg.wasm");
  if (existsSync(photonWasm)) copyFileSync(photonWasm, join(runtimeDir, "photon_rs_bg.wasm"));

  // fff's native library must travel with the runtime: @ff-labs/fff-node resolves it from
  // its package path under node_modules, which is deleted after install. fff-search points
  // FFF_C_LIB at this copied file before importing the binding.
  const fffRoot = join(root, "node_modules", "@ff-labs");
  const fffLibName = process.platform === "darwin" ? "libfff_c.dylib" : "libfff_c.so";
  let copiedFff = false;
  if (existsSync(fffRoot)) {
    for (const entry of readdirSync(fffRoot)) {
      if (!entry.startsWith("fff-bin-")) continue;
      const lib = join(fffRoot, entry, fffLibName);
      if (existsSync(lib)) {
        copyFileSync(lib, join(runtimeDir, fffLibName));
        copiedFff = true;
        break;
      }
    }
  }
  if (!copiedFff) throw new Error(`fff native library not found under ${fffRoot} (${fffLibName})`);

  await buildCodemodeWorker(root, join(runtimeDir, "codemode-worker.js"));
}

/** Builds the npm/Node bundle (pi SDK bundled) plus its sdk-runtime assets into `outdir`. */
export async function buildNodeDist(root: string, outdir: string): Promise<void> {
  rmSync(outdir, { recursive: true, force: true });
  mkdirSync(outdir, { recursive: true });
  // D4: bundle the pi packages with our code so Node does not load thousands of files
  // from node_modules at startup. __FREEPI_BUNDLED__ skips the external-division preflight.
  const result = await Bun.build({
    entrypoints: [join(root, "src", "index.ts")],
    outdir,
    target: "node",
    splitting: true,
    minify: true,
    define: { __FREEPI_BUNDLED__: "true" },
    // Keep the native-backed fff package external: bundling bakes the build machine's absolute
    // node_modules path into the artifact (the installed copy then cannot find libfff_c).
    external: ["@ff-labs/fff-node", "ffi-rs"],
    banner: "#!/usr/bin/env node",
  });
  if (!result.success) throw new Error(`node dist build failed:\n${logsText(result.logs)}`);

  mkdirSync(join(outdir, "skill-helpers"), { recursive: true });
  for (const name of SKILL_HELPERS) {
    copyFileSync(join(root, "src", "skill-helpers", name), join(outdir, "skill-helpers", name));
  }

  await copyRuntimeAssets(root, join(outdir, "sdk-runtime"));
  chmodSync(join(outdir, "index.js"), 0o755);
}

if (import.meta.main) {
  const runtimeDir = process.argv[2];
  if (!runtimeDir) {
    console.error("usage: bun scripts/build-runtime.ts <runtime-dir>");
    process.exit(2);
  }
  await copyRuntimeAssets(process.cwd(), runtimeDir);
}
