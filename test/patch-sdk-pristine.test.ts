import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { cpSync, existsSync, linkSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EXPECTED_SDK_VERSIONS,
  EXTRA_PATCHED_FILES,
  PATCH_REVISION,
  PATCH_STATE_FILE,
  PATCHED_PROVIDER_HELPER,
  patchSdk,
} from "../scripts/patch-sdk";
import { copySdkFixture, createPristineSdkRoot, PRISTINE_SDK_PACKAGES } from "./sdk-pristine";

const PKG_DIR = join(import.meta.dir, "..");
const baseline = JSON.parse(readFileSync(join(PKG_DIR, "scripts/sdk-baseline.json"), "utf8")) as {
  sdkVersions: Record<string, string>;
  pristineFiles: Record<string, string>;
};

const tempDirs: string[] = [];
let pristineRoot: string;

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function pkgPath(root: string, relativePath: string): string {
  return join(root, "node_modules", ...relativePath.split("/"));
}

beforeAll(async () => {
  pristineRoot = await createPristineSdkRoot();
});

afterAll(() => {
  for (const dir of [...tempDirs, pristineRoot].filter(Boolean)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

const MARKERS: Array<[string, string[]]> = [
  ["@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js", ["freePiDarkThemeOnly"]],
  [
    "@earendil-works/pi-coding-agent/dist/modes/interactive/components/settings-selector.js",
    ["freePiThemeSettingRemoved"],
  ],
  ["@earendil-works/pi-coding-agent/dist/modes/interactive/interactive-mode.js", ["freePiHighlightAllDisabled"]],
  [
    "@earendil-works/pi-coding-agent/dist/modes/interactive/components/session-selector.js",
    ["freePiDeleteSidecar", "removeSidecar"],
  ],
  ["@earendil-works/pi-coding-agent/dist/core/slash-commands.js", ["freePiSlashCommandsTrimmed"]],
  [
    "@earendil-works/pi-coding-agent/dist/utils/image-resize.js",
    ["Relative worker path disabled in free-pi-cli build"],
  ],
  ["@gravity-ai/api/dist/index.mjs", ["freePiGravityAxiosStub", "freePiGravityHardening"]],
  ["@gravity-ai/api/dist/index.js", ["freePiGravityAxiosStub", "freePiGravityHardening"]],
  ["@earendil-works/pi-ai/dist/api/openai-completions.js", ["parseStreamingJsonThrottle", "freePiCatchFinalParse"]],
  ["@earendil-works/pi-ai/dist/utils/sanitize-unicode.js", ["freePiWellFormed"]],
  ["@earendil-works/pi-ai/dist/api/transform-messages.js", ["freePiNoImages"]],
  ["@earendil-works/pi-coding-agent/dist/core/tools/edit.js", ["freePiEditNoPatch", "freePiFastEditDiff"]],
  ["@earendil-works/pi-coding-agent/dist/core/tools/edit-diff.js", ["freePiFastEditDiff", "freePiBlockParts"]],
  ["@earendil-works/pi-coding-agent/dist/core/extensions/runner.js", ["freePiReadOnlyContext"]],
  [
    "@earendil-works/pi-coding-agent/dist/core/tools/output-accumulator.js",
    ["freePiBackpressureDrain", "freePiTempFileError"],
  ],
  ["@earendil-works/pi-coding-agent/dist/utils/child-process.js", ["freePiPauseAwareGrace", "onResume"]],
  ["@earendil-works/pi-coding-agent/dist/core/tools/bash.js", ["freePiBackpressure"]],
  ["@earendil-works/pi-coding-agent/dist/extensions/mcp/config.js", ["freePiMcpAtomic"]],
  ["@earendil-works/pi-coding-agent/dist/extensions/mcp/cli.js", ["freePiMcpHelp"]],
  ["@earendil-works/pi-coding-agent/dist/core/mcp-servers.js", ["freePiNoCimd"]],
  ["@earendil-works/pi-coding-agent/dist/core/session-manager.js", ["freePiLazyLoad", "freePiOpenAsync("]],
  ["@earendil-works/pi-coding-agent/dist/core/agent-session-runtime.js", ["freePiOpenAsync"]],
  [
    "@earendil-works/pi-coding-agent/dist/core/tools/read.js",
    ["freePiStreamRead", "freePiReadWindow", "freePiHasMore"],
  ],
  ["@earendil-works/pi-coding-agent/dist/core/tools/ls.js", ["freePiLsDirents", "withFileTypes: true"]],
  ["@earendil-works/pi-coding-agent/dist/core/tools/truncate.js", ["freePiDefaultMaxBytes"]],
  ["@earendil-works/pi-coding-agent/dist/config.js", ["freePiRuntimeAssets", "freePiCodemodeWorkerDataUrl"]],
  ["@earendil-works/pi-coding-agent/dist/utils/photon.js", ["freePiRuntimeAssets"]],
  ["@earendil-works/pi-coding-agent/dist/core/model-runtime.js", ["freePiSnapshotModels"]],
  ["@earendil-works/pi-ai/dist/models.js", ["freePiResolveModels"]],
  ["@earendil-works/pi-ai/dist/image-models.js", ["freePiEnsureImageModels"]],
  ["@earendil-works/pi-ai/dist/providers/all.js", ["provider.__freePiLazy = true"]],
  ["@earendil-works/pi-ai/dist/providers/deepseek.js", ["freePiLazyModels"]],
  ["@earendil-works/pi-ai/dist/providers/deepseek.models.js", ["freePiLazyCatalog"]],
  [PATCHED_PROVIDER_HELPER, ["freePiLazyModels"]],
];

describe("pristine SDK patch verification", () => {
  test("baseline manifest matches the pinned package versions and test tarball versions", () => {
    expect(baseline.sdkVersions).toEqual(EXPECTED_SDK_VERSIONS);
    const packageJson = JSON.parse(readFileSync(join(PKG_DIR, "package.json"), "utf8")) as {
      dependencies: Record<string, string>;
    };
    for (const name of ["@earendil-works/pi-coding-agent", "@earendil-works/pi-ai", "@gravity-ai/api"]) {
      expect(baseline.sdkVersions[name]).toBe(packageJson.dependencies[name]);
    }
    expect(Object.fromEntries(PRISTINE_SDK_PACKAGES.map((pkg) => [pkg.name, pkg.version]))).toEqual(
      EXPECTED_SDK_VERSIONS,
    );
    expect(Object.keys(baseline.pristineFiles).length).toBeGreaterThan(100);
  });

  test("applies every patch to a truly pristine SDK, records state, and is idempotent", () => {
    const root = tempDir("freepi-patch-pristine-full-");
    cpSync(join(pristineRoot, "node_modules"), join(root, "node_modules"), { recursive: true });

    const beforeMismatches = Object.entries(baseline.pristineFiles).filter(
      ([relativePath, expected]) => sha256File(pkgPath(root, relativePath)) !== expected,
    );
    expect(beforeMismatches).toEqual([]);

    patchSdk(root);

    const unchanged = Object.entries(baseline.pristineFiles)
      .filter(([relativePath, expected]) => sha256File(pkgPath(root, relativePath)) === expected)
      .map(([relativePath]) => relativePath);
    expect(unchanged).toEqual([]);
    expect(existsSync(pkgPath(root, PATCHED_PROVIDER_HELPER))).toBe(true);

    for (const [relativePath, markers] of MARKERS) {
      const content = readFileSync(pkgPath(root, relativePath), "utf8");
      for (const marker of markers) expect(content).toContain(marker);
    }

    const statePath = pkgPath(root, PATCH_STATE_FILE);
    const state = JSON.parse(readFileSync(statePath, "utf8")) as {
      revision: number;
      scriptHash: string;
      sdkVersions: Record<string, string>;
      files: Record<string, string>;
    };
    expect(state.revision).toBe(PATCH_REVISION);
    expect(state.scriptHash).toMatch(/^[a-f0-9]{64}$/);
    expect(state.sdkVersions).toEqual(baseline.sdkVersions);
    expect(Object.keys(state.files).sort()).toEqual(
      [...Object.keys(baseline.pristineFiles), PATCHED_PROVIDER_HELPER, ...EXTRA_PATCHED_FILES].sort(),
    );

    const snapshot = Object.fromEntries(
      Object.keys(state.files).map((relativePath) => [relativePath, sha256File(pkgPath(root, relativePath))]),
    );
    const stateBefore = readFileSync(statePath, "utf8");
    patchSdk(root);
    const second = Object.fromEntries(
      Object.keys(state.files).map((relativePath) => [relativePath, sha256File(pkgPath(root, relativePath))]),
    );
    expect(second).toEqual(snapshot);
    expect(readFileSync(statePath, "utf8")).toBe(stateBefore);
  });

  test("rejects modified files that do not match the pristine baseline", () => {
    const root = tempDir("freepi-patch-baseline-");
    copySdkFixture(pristineRoot, root);
    const target = pkgPath(root, "@earendil-works/pi-ai/dist/utils/sanitize-unicode.js");
    writeFileSync(target, `${readFileSync(target, "utf8")}\n// modified\n`);
    expect(() => patchSdk(root)).toThrow(/do not match the pristine .* baseline/i);
  });

  test("rejects unexpected SDK package versions", () => {
    const root = tempDir("freepi-patch-version-");
    copySdkFixture(pristineRoot, root);
    const packageJsonPath = join(root, "node_modules", "@earendil-works", "pi-ai", "package.json");
    const packageJson = JSON.parse(readFileSync(packageJsonPath, "utf8")) as { version: string };
    packageJson.version = "9.9.9";
    writeFileSync(packageJsonPath, JSON.stringify(packageJson));
    expect(() => patchSdk(root)).toThrow(/SDK version mismatch for @earendil-works\/pi-ai/i);
  });

  test("rejects stale patch state revisions and tampered patched files", () => {
    const staleRoot = tempDir("freepi-patch-stale-state-");
    copySdkFixture(pristineRoot, staleRoot);
    patchSdk(staleRoot);
    const staleStatePath = pkgPath(staleRoot, PATCH_STATE_FILE);
    const state = JSON.parse(readFileSync(staleStatePath, "utf8")) as { revision: number };
    state.revision = PATCH_REVISION - 1;
    writeFileSync(staleStatePath, JSON.stringify(state));
    expect(() => patchSdk(staleRoot)).toThrow(/stale free-pi SDK patch state/i);

    const tamperedRoot = tempDir("freepi-patch-tampered-");
    copySdkFixture(pristineRoot, tamperedRoot);
    patchSdk(tamperedRoot);
    const configPath = pkgPath(tamperedRoot, "@earendil-works/pi-coding-agent/dist/config.js");
    writeFileSync(configPath, `${readFileSync(configPath, "utf8")}\n// tampered\n`);
    expect(() => patchSdk(tamperedRoot)).toThrow(/was modified after patching/i);

    for (const invalidState of ["not json", "[]", "null", '{"revision":12,"sdkVersions":{},"files":[]}']) {
      const invalidRoot = tempDir("freepi-patch-invalid-state-");
      copySdkFixture(pristineRoot, invalidRoot);
      writeFileSync(pkgPath(invalidRoot, PATCH_STATE_FILE), invalidState);
      expect(() => patchSdk(invalidRoot)).toThrow(/invalid free-pi SDK patch state/i);
    }
  });

  test("breaks hardlinks when patching instead of poisoning a shared Bun cache copy", () => {
    const root = tempDir("freepi-patch-hardlink-");
    copySdkFixture(pristineRoot, root);
    const target = pkgPath(root, "@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js");
    const cacheCopy = join(root, "bun-cache-theme.js");
    linkSync(target, cacheCopy);
    const pristine = readFileSync(target, "utf8");
    patchSdk(root);
    expect(readFileSync(cacheCopy, "utf8")).toBe(pristine);
    expect(readFileSync(target, "utf8")).not.toBe(pristine);
    expect(readFileSync(target, "utf8")).toContain("freePiDarkThemeOnly");
  });

  test("fails loudly when any patch anchor is missing", () => {
    const cases: Array<{ name: string; rel: string; from: string; to: string; error: RegExp }> = [
      {
        name: "theme",
        rel: "@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js",
        from: 'const lightPath = path.join(themesDir, "light.json");',
        to: 'const lightPath = path.join(themesDir, "light-v2.json");',
        error: /theme\.js dark-only theme target not found/,
      },
      {
        name: "settings",
        rel: "@earendil-works/pi-coding-agent/dist/modes/interactive/components/settings-selector.js",
        from: 'id: "theme"',
        to: 'id: "appearance"',
        error: /settings-selector\.js theme setting target not found/,
      },
      {
        name: "highlight",
        rel: "@earendil-works/pi-coding-agent/dist/modes/interactive/interactive-mode.js",
        from: "void loadAllHighlightLanguages()",
        to: "void loadAllHighlightLanguagesLegacy()",
        error: /interactive-mode\.js highlight language target not found/,
      },
      {
        name: "gravity mjs",
        rel: "@gravity-ai/api/dist/index.mjs",
        from: 'import axios from "axios";',
        to: 'import axios from "axios-legacy";',
        error: /gravity index\.mjs axios import target not found/,
      },
      {
        name: "gravity cjs",
        rel: "@gravity-ai/api/dist/index.js",
        from: 'var import_axios = __toESM(require("axios"));',
        to: 'var import_axios = __toESM(require("axios-legacy"));',
        error: /gravity index\.js axios import target not found/,
      },
      {
        name: "image resize",
        rel: "@earendil-works/pi-coding-agent/dist/utils/image-resize.js",
        from: 'resizeImageInWorker("./src/utils/image-resize-worker.ts"',
        to: 'resizeImageInWorker("./src/utils/image-resize-worker-v2.ts"',
        error: /image-resize worker patch target not found/,
      },
      {
        name: "openai completions throttle",
        rel: "@earendil-works/pi-ai/dist/api/openai-completions.js",
        from: 'block.partialArgs = (block.partialArgs ?? "") + toolCall.function.arguments;',
        to: 'block.partialArgs = (block.partialArgs ?? "") + toolCall.function.arguments + "";',
        error: /openai-completions streaming parse target not found/,
      },
      {
        name: "output accumulator",
        rel: "@earendil-works/pi-coding-agent/dist/core/tools/output-accumulator.js",
        from: "    getLastLineBytes() {",
        to: "    getLastLineBytesRenamed() {",
        error: /output-accumulator\.js getLastLineBytes target not found/,
      },
      {
        name: "child process",
        rel: "@earendil-works/pi-coding-agent/dist/utils/child-process.js",
        from: '            child.stdout?.removeListener("data", onData);',
        to: '            child.stdout?.removeListener("data", onDataLegacy);',
        error: /child-process\.js cleanup target not found/,
      },
      {
        name: "bash",
        rel: "@earendil-works/pi-coding-agent/dist/core/tools/bash.js",
        from: "        exec: async (command, cwd, { onData, signal, timeout, env }) => {",
        to: "        exec: async (command, cwd, { onData, signal, timeout, envVars }) => {",
        error: /bash\.js exec header target not found/,
      },
      {
        name: "session manager line loader",
        rel: "@earendil-works/pi-coding-agent/dist/core/session-manager.js",
        from: '    let pending = "";',
        to: '    let pendingBuffer = "";',
        error: /session-manager\.js pending target not found/,
      },
      {
        name: "session manager lazy loader",
        rel: "@earendil-works/pi-coding-agent/dist/core/session-manager.js",
        from: "export function loadEntriesFromFile(filePath) {",
        to: "export function loadEntriesFromFileLegacy(filePath) {",
        error: /session-manager\.js loadEntriesFromFile target not found/,
      },
      {
        name: "session runtime",
        rel: "@earendil-works/pi-coding-agent/dist/core/agent-session-runtime.js",
        from: "        const sessionManager = SessionManager.open(sessionPath, undefined, options?.cwdOverride);",
        to: "        const sessionManager = SessionManager.openLegacy(sessionPath, undefined, options?.cwdOverride);",
        error: /agent-session-runtime\.js SessionManager\.open target not found/,
      },
      {
        name: "slash commands",
        rel: "@earendil-works/pi-coding-agent/dist/core/slash-commands.js",
        from: 'name: "import",',
        to: 'name: "importLegacy",',
        error: /slash-commands\.js import entry target not found/,
      },
      {
        name: "edit tool",
        rel: "@earendil-works/pi-coding-agent/dist/core/tools/edit.js",
        from: "generateUnifiedPatch",
        to: "generateUnifiedPatchLegacy",
        error: /edit\.js import target not found/,
      },
      {
        name: "edit diff",
        rel: "@earendil-works/pi-coding-agent/dist/core/tools/edit-diff.js",
        from: "    return fuzzyContent.split(fuzzyOldText).length - 1;",
        to: "    return fuzzyContent.split(fuzzyOldText).length - 2;",
        error: /edit-diff\.js countOccurrences target not found/,
      },
      {
        name: "sanitize unicode",
        rel: "@earendil-works/pi-ai/dist/utils/sanitize-unicode.js",
        from: "export function sanitizeSurrogates(text) {",
        to: "export function sanitizeSurrogatesLegacy(text) {",
        error: /sanitize-unicode\.js target not found/,
      },
      {
        name: "transform messages",
        rel: "@earendil-works/pi-ai/dist/api/transform-messages.js",
        from: "function replaceImagesWithPlaceholder(content, placeholder) {",
        to: "function replaceImagesWithPlaceholderLegacy(content, placeholder) {",
        error: /transform-messages\.js replaceImagesWithPlaceholder target not found/,
      },
      {
        name: "runner context",
        rel: "@earendil-works/pi-coding-agent/dist/core/extensions/runner.js",
        from: "    async emitContext(messages) {",
        to: "    async emitContextLegacy(messages) {",
        error: /runner\.js emitContext target not found/,
      },
      {
        name: "streaming read",
        rel: "@earendil-works/pi-coding-agent/dist/core/tools/read.js",
        from: 'import { constants } from "fs";',
        to: 'import { constants as fsConstants } from "fs";',
        error: /read\.js fs import target not found/,
      },
      {
        name: "truncate defaults",
        rel: "@earendil-works/pi-coding-agent/dist/core/tools/truncate.js",
        from: "export const DEFAULT_MAX_BYTES = 50 * 1024; // 50KB",
        to: "export const DEFAULT_MAX_BYTES = 50000; // 50KB",
        error: /truncate\.js DEFAULT_MAX_BYTES target not found/,
      },
      {
        name: "models merged baselineModels",
        rel: "@earendil-works/pi-ai/dist/models.js",
        from: "        const merged = [...baselineModels];",
        to: "        const merged = [...baselineModelsSnapshot];",
        error: /models\.js merged baselineModels target not found/,
      },
      {
        name: "provider main lazy catalog",
        rel: "@earendil-works/pi-ai/dist/providers/deepseek.js",
        from: "models: Object.values(DEEPSEEK_MODELS),",
        to: "models: Object.values(DEEPSEEK_MODEL_LIST),",
        error: /deepseek\.js: model catalog Object\.values target not found/,
      },
      {
        name: "provider models JSON import",
        rel: "@earendil-works/pi-ai/dist/providers/deepseek.models.js",
        from: 'import values from "./data/deepseek.json" with { type: "json" };',
        to: 'import values from "./data/deepseek.json" with { type: "json-legacy" };',
        error: /deepseek\.models\.js: JSON model data import target not found/,
      },
      {
        name: "models createProvider",
        rel: "@earendil-works/pi-ai/dist/models.js",
        from: "export function createProvider(input) {",
        to: "export function createProviderLegacy(input) {",
        error: /models\.js createProvider target not found/,
      },
      {
        name: "provider list",
        rel: "@earendil-works/pi-ai/dist/providers/all.js",
        from: "export function builtinProviders() {",
        to: "export function builtinProvidersLegacy() {",
        error: /all\.js builtinProviders target not found/,
      },
      {
        name: "image models",
        rel: "@earendil-works/pi-ai/dist/image-models.js",
        from: "const imageModelsByProvider = new Map();",
        to: "const imageModelsByProvider = new WeakMap();",
        error: /image-models\.js init target not found/,
      },
      {
        name: "model runtime",
        rel: "@earendil-works/pi-coding-agent/dist/core/model-runtime.js",
        from: "/** Credentials changed successfully, but the local model/auth snapshot could not be synchronized. */",
        to: "/** Local snapshot synchronization warning. */",
        error: /model-runtime\.js helper target not found/,
      },
      {
        name: "runtime config",
        rel: "@earendil-works/pi-coding-agent/dist/config.js",
        from: '    quickJSWasmPath ??= createRequire(import.meta.url).resolve("quickjs-wasi/quickjs.wasm");',
        to: '    quickJSWasmPath ??= createRequire(import.meta.url).resolve("quickjs-wasi/quickjs-v2.wasm");',
        error: /config\.js getQuickJSWasmPath target not found/,
      },
      {
        name: "photon runtime path",
        rel: "@earendil-works/pi-coding-agent/dist/utils/photon.js",
        from: "function getFallbackWasmPaths() {",
        to: "function getFallbackWasmPathsLegacy() {",
        error: /photon\.js fallback target not found/,
      },
    ];

    for (const testCase of cases) {
      const root = mkdtempSync(join(tmpdir(), "freepi-patch-anchor-"));
      try {
        copySdkFixture(pristineRoot, root);
        const path = pkgPath(root, testCase.rel);
        const content = readFileSync(path, "utf8");
        if (!content.includes(testCase.from)) {
          throw new Error(`anchor mutation setup failed for ${testCase.name}: ${testCase.rel} lacks ${testCase.from}`);
        }
        writeFileSync(path, content.replace(testCase.from, testCase.to));
        expect(() => patchSdk(root, { skipBaselineVerification: true }), testCase.name).toThrow(testCase.error);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  });
});
