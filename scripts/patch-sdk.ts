// Build-time patches for the pi SDK used by the compiled free-pi-cli installer.
// Kept in one idempotent script so install.sh, tests and future Node bundles apply the
// same patches. Bump PATCH_REVISION and CACHE_VERSION in install.sh whenever a patch changes.
// Any edit to this file changes scriptHash(); an already-patched node_modules then needs the
// full reinstall shown in REINSTALL_HINT before it can be patched again.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

interface SdkBaseline {
  sdkVersions: Record<string, string>;
  pristineFiles: Record<string, string>;
}

interface PatchState {
  revision: number;
  scriptHash: string;
  sdkVersions: Record<string, string>;
  files: Record<string, string>;
}

export interface PatchSdkOptions {
  /** Test-only escape hatch to exercise individual anchor checks without the pristine hash gate. */
  skipBaselineVerification?: boolean;
}

export const PATCH_REVISION = 21;
export const PATCH_STATE_FILE = ".free-pi-patch-state.json";
export const PATCHED_PROVIDER_HELPER = "@earendil-works/pi-ai/dist/providers/free-pi-models.js";
export const EXTRA_PATCHED_FILES = [
  "@earendil-works/pi-coding-agent/dist/modes/interactive/components/session-selector.js",
] as const;

const baseline = JSON.parse(
  readFileSync(fileURLToPath(new URL("./sdk-baseline.json", import.meta.url)), "utf8"),
) as SdkBaseline;
export const EXPECTED_SDK_VERSIONS = baseline.sdkVersions;
const REINSTALL_HINT =
  "remove node_modules and reinstall dependencies (rm -rf node_modules && bun install --frozen-lockfile " +
  '--backend=copyfile; if an older hardlinked install poisoned the Bun cache, run "bun pm cache rm" first)';

function read(path: string): string {
  return readFileSync(path, "utf8");
}

function writeIfChanged(path: string, before: string, after: string): void {
  if (after === before) return;
  // Write through a fresh inode instead of mutating the existing file in place: Bun's default
  // hardlink backend shares node_modules files with its cache, and in-place writes would poison
  // the cached pristine SDK for later installs.
  const temporaryPath = `${path}.freepi-${process.pid}-${Math.random().toString(36).slice(2)}.tmp`;
  try {
    writeFileSync(temporaryPath, after);
    renameSync(temporaryPath, path);
  } finally {
    rmSync(temporaryPath, { force: true });
  }
}

function requireFile(path: string, label: string): string {
  if (!existsSync(path)) throw new Error(`${label} not found: ${path}`);
  return path;
}

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function modulePath(modules: string, relativePath: string): string {
  return join(modules, ...relativePath.split("/"));
}

function verifySdkVersions(modules: string): Record<string, string> {
  const versions: Record<string, string> = {};
  for (const [name, expected] of Object.entries(baseline.sdkVersions)) {
    const packageJsonPath = join(modules, ...name.split("/"), "package.json");
    if (!existsSync(packageJsonPath))
      throw new Error(`SDK package metadata not found: ${packageJsonPath} (expected ${name}@${expected})`);
    const parsed = JSON.parse(read(packageJsonPath)) as { version?: string };
    if (parsed.version !== expected) {
      throw new Error(
        `SDK version mismatch for ${name}: expected ${expected}, found ${parsed.version ?? "unknown"}. ` +
          "Revalidate the SDK patches in scripts/patch-sdk.ts, then update scripts/sdk-baseline.json, PATCH_REVISION and CACHE_VERSION.",
      );
    }
    versions[name] = parsed.version;
  }
  return versions;
}

function verifyPristineSdk(modules: string): void {
  const mismatches: string[] = [];
  for (const [relativePath, expected] of Object.entries(baseline.pristineFiles)) {
    const path = modulePath(modules, relativePath);
    if (!existsSync(path)) {
      mismatches.push(`${relativePath} (missing)`);
      continue;
    }
    if (sha256(readFileSync(path)) !== expected) mismatches.push(relativePath);
  }
  if (mismatches.length > 0) {
    const listed = mismatches.slice(0, 5).join(", ");
    const more = mismatches.length > 5 ? `, +${mismatches.length - 5} more` : "";
    throw new Error(
      `SDK files do not match the pristine ${Object.values(baseline.sdkVersions)[0]} baseline ` +
        `(${mismatches.length} changed: ${listed}${more}). node_modules may be patched by an older free-pi ` +
        `revision or modified; ${REINSTALL_HINT}. If the SDK was intentionally updated, revalidate ` +
        "scripts/patch-sdk.ts and regenerate scripts/sdk-baseline.json.",
    );
  }
}

function patchedFilePaths(): string[] {
  return [...Object.keys(baseline.pristineFiles), PATCHED_PROVIDER_HELPER, ...EXTRA_PATCHED_FILES].sort();
}

function collectPatchedHashes(modules: string): Record<string, string> {
  const hashes: Record<string, string> = {};
  for (const relativePath of patchedFilePaths()) {
    const path = modulePath(modules, relativePath);
    if (!existsSync(path)) throw new Error(`patched SDK file missing: ${relativePath}`);
    hashes[relativePath] = sha256(readFileSync(path));
  }
  return hashes;
}

function verifyPatchedState(modules: string, versions: Record<string, string>): boolean {
  const statePath = join(modules, PATCH_STATE_FILE);
  if (!existsSync(statePath)) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(read(statePath));
  } catch {
    throw new Error(`invalid free-pi SDK patch state: ${statePath}; ${REINSTALL_HINT}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`invalid free-pi SDK patch state: ${statePath}; ${REINSTALL_HINT}`);
  }
  const state = parsed as PatchState;
  if (!state.files || typeof state.files !== "object" || Array.isArray(state.files)) {
    throw new Error(`invalid free-pi SDK patch state files map: ${statePath}; ${REINSTALL_HINT}`);
  }
  if (state.revision !== PATCH_REVISION) {
    throw new Error(
      `stale free-pi SDK patch state (revision ${state.revision}, current ${PATCH_REVISION}); ${REINSTALL_HINT}`,
    );
  }
  if (state.scriptHash !== scriptHash()) {
    throw new Error(`stale free-pi SDK patch state (patch-sdk.ts changed); ${REINSTALL_HINT}`);
  }
  for (const [name, version] of Object.entries(versions)) {
    if (state.sdkVersions?.[name] !== version) {
      throw new Error(
        `free-pi SDK patch state versions are stale (${name}: ${state.sdkVersions?.[name] ?? "missing"} != ${version}); ` +
          REINSTALL_HINT,
      );
    }
  }
  const expectedPaths = patchedFilePaths();
  const statePaths = Object.keys(state.files).sort();
  if (JSON.stringify(statePaths) !== JSON.stringify(expectedPaths)) {
    throw new Error(
      `free-pi SDK patch state file list is out of date (${statePaths.length} recorded, ${expectedPaths.length} expected); ` +
        REINSTALL_HINT,
    );
  }
  const actual = collectPatchedHashes(modules);
  for (const relativePath of expectedPaths) {
    if (state.files[relativePath] !== actual[relativePath]) {
      throw new Error(`patched SDK file ${relativePath} was modified after patching; ${REINSTALL_HINT}`);
    }
  }
  return true;
}

function scriptHash(): string {
  return sha256(readFileSync(fileURLToPath(new URL("./patch-sdk.ts", import.meta.url))));
}

function writePatchState(modules: string, versions: Record<string, string>): void {
  const statePath = join(modules, PATCH_STATE_FILE);
  const state: PatchState = {
    revision: PATCH_REVISION,
    scriptHash: scriptHash(),
    sdkVersions: versions,
    files: collectPatchedHashes(modules),
  };
  const before = existsSync(statePath) ? read(statePath) : "";
  writeIfChanged(statePath, before, `${JSON.stringify(state, null, 2)}\n`);
}

/** Applies every SDK patch under `<srcDir>/node_modules`. Idempotent. */
export function patchSdk(srcDir: string, options: PatchSdkOptions = {}): void {
  const modules = join(srcDir, "node_modules");
  const sdkVersions = verifySdkVersions(modules);
  if (!options.skipBaselineVerification) {
    if (verifyPatchedState(modules, sdkVersions)) return;
    verifyPristineSdk(modules);
  }
  const piDist = join(modules, "@earendil-works", "pi-coding-agent", "dist");
  const interactiveDist = join(piDist, "modes", "interactive");

  // Dark theme only: the pi SDK always reads dark.json and light.json. Drop the light
  // built-in so only dark.json is needed and listed.
  const themePath = requireFile(join(interactiveDist, "theme", "theme.js"), "theme.js");
  const themeBefore = read(themePath);
  const themeMarker = "freePiDarkThemeOnly";
  if (!themeBefore.includes(themeMarker)) {
    const lightPathLine = 'const lightPath = path.join(themesDir, "light.json");';
    const lightEntryNeedle = 'light: JSON.parse(stripBom(fs.readFileSync(lightPath, "utf-8"))),';
    if (!themeBefore.includes(lightPathLine) || !themeBefore.includes(lightEntryNeedle))
      throw new Error("theme.js dark-only theme target not found");
    const themeAfter = `// ${themeMarker}: dark theme only (light.json removed).\n${themeBefore
      .split("\n")
      .filter((line) => !line.includes(lightPathLine) && !line.includes(lightEntryNeedle))
      .join("\n")}`;
    if (themeAfter.includes(lightPathLine) || !themeAfter.includes(themeMarker))
      throw new Error("theme.js dark-only theme patch failed");
    writeIfChanged(themePath, themeBefore, themeAfter);
  }

  // Remove the Theme row from the /settings menu (theme switching is disabled).
  const selectorPath = requireFile(join(interactiveDist, "components", "settings-selector.js"), "settings-selector.js");
  const selectorBefore = read(selectorPath);
  const selectorMarker = "freePiThemeSettingRemoved";
  if (!selectorBefore.includes(selectorMarker)) {
    const selectorTarget = /\n\s*\{\s*id: "theme",[\s\S]*?new ThemeSubmenu\([^\n]*\),\s*\},/;
    if (!selectorTarget.test(selectorBefore)) throw new Error("settings-selector.js theme setting target not found");
    const selectorRemoved = selectorBefore.replace(selectorTarget, "");
    if (selectorRemoved.includes('id: "theme"')) throw new Error("failed to remove the theme setting");
    const selectorAfter = `// ${selectorMarker}\n${selectorRemoved}`;
    if (!selectorAfter.includes(selectorMarker)) throw new Error("settings-selector.js theme setting patch failed");
    writeIfChanged(selectorPath, selectorBefore, selectorAfter);
  }

  // Remove the built-in /import, /share and /bug commands from the SDK autocomplete list.
  const slashCommandsPath = requireFile(join(piDist, "core", "slash-commands.js"), "slash-commands.js");
  const slashCommandsBefore = read(slashCommandsPath);
  const slashCommandsMarker = "freePiSlashCommandsTrimmed";
  if (!slashCommandsBefore.includes(slashCommandsMarker)) {
    let slashCommandsAfter = slashCommandsBefore;
    for (const name of ["import", "share", "bug"]) {
      const entry = new RegExp(`\\n\\s*\\{ name: "${name}",[^\\n]*\\},`);
      if (!entry.test(slashCommandsAfter)) throw new Error(`slash-commands.js ${name} entry target not found`);
      slashCommandsAfter = slashCommandsAfter.replace(entry, "");
    }
    if (/name: "(?:import|share|bug)"/.test(slashCommandsAfter)) {
      throw new Error("failed to remove built-in slash commands");
    }
    const slashCommandsPatched = `// ${slashCommandsMarker}\n${slashCommandsAfter}`;
    writeIfChanged(slashCommandsPath, slashCommandsBefore, slashCommandsPatched);
  }

  // The SDK eagerly imports all highlight.js languages in the background after the first
  // render (~180 ms CPU and ~10 MB RSS under Bun). The 21 common languages are already
  // registered eagerly; keep those and drop the all-languages call for this minimal fork.
  // Also remove the /import, /share and /bug dispatch branches, implementations, imports and the /bug crash hint.
  const interactivePath = requireFile(join(interactiveDist, "interactive-mode.js"), "interactive-mode.js");
  const interactiveBefore = read(interactivePath);
  const interactiveMarker = "freePiHighlightAllDisabled";
  if (!interactiveBefore.includes(interactiveMarker)) {
    const highlightPattern = /\n\s*void loadAllHighlightLanguages\(\)\.then\(\(\) => \{[\s\S]*?\}\);/;
    if (!highlightPattern.test(interactiveBefore))
      throw new Error("interactive-mode.js highlight language target not found");
    let interactiveAfter = interactiveBefore.replace(
      highlightPattern,
      `\n        // ${interactiveMarker}: loadAllHighlightLanguages disabled in free-pi-cli minimal build`,
    );
    if (!interactiveAfter.includes(interactiveMarker) || /void loadAllHighlightLanguages\(\)/.test(interactiveAfter))
      throw new Error("interactive-mode.js highlight language patch failed");
    const removedCommandBranches = [
      /\n            if \(text === "\/import" \|\| text\.startsWith\("\/import "\)\) \{\n                await this\.handleImportCommand\(text\);\n                this\.editor\.setText\(""\);\n                return;\n            \}/,
      /\n            if \(text === "\/share"\) \{\n                await this\.handleShareCommand\(\);\n                this\.editor\.setText\(""\);\n                return;\n            \}/,
      /\n            if \(text === "\/bug" \|\| text\.startsWith\("\/bug "\)\) \{\n                const hint = text\.slice\("\/bug"\.length\)\.trim\(\);\n                this\.editor\.setText\(""\);\n                await this\.handleBugCommand\(hint \? hint : undefined\);\n                return;\n            \}/,
    ];
    for (const branch of removedCommandBranches) {
      if (branch.test(interactiveAfter)) interactiveAfter = interactiveAfter.replace(branch, "");
    }
    if (/text === "\/(?:import|share|bug)"/.test(interactiveAfter)) {
      throw new Error("failed to remove built-in slash command dispatch");
    }
    for (const importLine of [
      'import { reportBug } from "./bug-report.js";\n',
      'import { shareSession } from "./session-share.js";\n',
      'import { SessionImportFileNotFoundError } from "../../core/agent-session-runtime.js";\n',
    ]) {
      interactiveAfter = interactiveAfter.replace(importLine, "");
    }
    const removeMethod = (text: string, start: string, end: string): string => {
      const a = text.indexOf(start);
      if (a < 0) return text;
      const b = text.indexOf(end, a + start.length);
      if (b < 0) throw new Error(`failed to remove SDK method ${start.trim()}`);
      return text.slice(0, a) + text.slice(b);
    };
    interactiveAfter = removeMethod(
      interactiveAfter,
      "    async handleImportCommand(text) {",
      "    async handleShareCommand() {",
    );
    interactiveAfter = removeMethod(
      interactiveAfter,
      "    async handleShareCommand() {",
      "    async handleBugCommand(hint) {",
    );
    interactiveAfter = removeMethod(
      interactiveAfter,
      "    async handleBugCommand(hint) {",
      "    async handleCopyCommand(",
    );
    if (
      interactiveAfter.includes("handleImportCommand") ||
      interactiveAfter.includes("handleShareCommand") ||
      interactiveAfter.includes("handleBugCommand") ||
      interactiveAfter.includes("./bug-report.js") ||
      interactiveAfter.includes("./session-share.js") ||
      interactiveAfter.includes("SessionImportFileNotFoundError")
    ) {
      throw new Error("failed to remove built-in slash command implementations");
    }
    interactiveAfter = interactiveAfter.replace(
      /    crashReportInstructions\(\) \{\n        const resume = this\.session\.sessionFile \? `run \\`\$\{APP_NAME\} -r\\` to resume the session, then` : "start pi and";\n        return `To report this crash: \$\{resume\} run \/bug\. The crash details are attached automatically\.`;\n    \}/,
      '    crashReportInstructions() {\n        return "Crash details were recorded locally.";\n    }',
    );
    interactiveAfter = interactiveAfter.replace(
      /    suggestBugReport\(\) \{\n        if \(this\.bugReportHintShown\)\n            return;\n        this\.bugReportHintShown = true;\n        this\.chatContainer\.addChild\(new ThemedText\(\(\) => theme\.fg\("muted", `If this looks like a \$\{APP_NAME\} bug, \/bug sends a report to the developers\.`\), this\.outputPad, 0\)\);\n        this\.ui\.requestRender\(\);\n    \}/,
      "    suggestBugReport() {\n        return;\n    }",
    );
    interactiveAfter = interactiveAfter.replace(
      /            this\.showWarning\(`\$\{APP_NAME\} crashed on \$\{when\} \(\$\{crash\.message\}\)\. Run \/bug to report it; the crash details are attached automatically\.`\);/,
      "            this.showWarning(`${APP_NAME} crashed on ${when} (${crash.message}). The crash details were recorded locally.`);",
    );
    if (
      interactiveAfter.includes("run /bug") ||
      interactiveAfter.includes("Run /bug") ||
      interactiveAfter.includes("If this looks like a ${APP_NAME} bug, /bug")
    ) {
      throw new Error("failed to remove /bug hints");
    }
    writeIfChanged(interactivePath, interactiveBefore, interactiveAfter);
  }

  // Gravity's pixel SDK imports axios at module load only for its unused GravityClient ad API;
  // the terminal pixel itself uses fetch. Stubbing that import removes ~90 ms and the axios
  // module graph from every compiled startup while keeping the Gravity SDK pixel intact.
  const gravityDist = join(modules, "@gravity-ai", "api", "dist");
  const gravityMarker = "freePiGravityAxiosStub";
  const gravityStub =
    `// ${gravityMarker}\n` +
    'const axios = { create() { throw new Error("GravityClient is not used by free-pi-cli"); }, isAxiosError() { return false; } };';
  const gravityMjs = requireFile(join(gravityDist, "index.mjs"), "gravity index.mjs");
  const gravityMjsBefore = read(gravityMjs);
  if (!gravityMjsBefore.includes(gravityMarker)) {
    const needle = 'import axios from "axios";';
    if (!gravityMjsBefore.includes(needle)) throw new Error("gravity index.mjs axios import target not found");
    const after = gravityMjsBefore.replace(needle, gravityStub);
    if (!after.includes(gravityMarker) || after.includes(needle))
      throw new Error("gravity index.mjs axios stub patch failed");
    writeIfChanged(gravityMjs, gravityMjsBefore, after);
  }
  const gravityCjs = requireFile(join(gravityDist, "index.js"), "gravity index.js");
  const gravityCjsBefore = read(gravityCjs);
  if (!gravityCjsBefore.includes(gravityMarker)) {
    const needle = 'var import_axios = __toESM(require("axios"));';
    if (!gravityCjsBefore.includes(needle)) throw new Error("gravity index.js axios import target not found");
    const after = gravityCjsBefore.replace(
      needle,
      `// ${gravityMarker}\nvar import_axios = { default: { create() { throw new Error("GravityClient is not used by free-pi-cli"); }, isAxiosError() { return false; } } };`,
    );
    if (!after.includes(gravityMarker) || after.includes(needle))
      throw new Error("gravity index.js axios stub patch failed");
    writeIfChanged(gravityCjs, gravityCjsBefore, after);
  }
  // Harden Gravity's background persistence and fetch: private 0600 files in a 0700 dir and a
  // 5 s timeout on its tracking POSTs (which otherwise hold sockets open indefinitely).
  for (const [gravityPath, label] of [
    [gravityMjs, "index.mjs"],
    [gravityCjs, "index.js"],
  ] as const) {
    const before = read(gravityPath);
    if (before.includes("freePiGravityHardening")) continue;
    let after = before;
    const mkdirNeedle = "    _fs.mkdirSync(dir, { recursive: true });";
    const mkdirReplacement = [
      "    // freePiGravityHardening: keep persisted Gravity identifiers private to this user.",
      "    _fs.mkdirSync(dir, { recursive: true, mode: 0o700 });",
      "    try { _fs.chmodSync(dir, 0o700); } catch { }",
    ].join("\n");
    const writeNeedle = '    _fs.writeFileSync(filePath, JSON.stringify(data), "utf-8");';
    const writeReplacement = [
      "    // freePiGravityHardening: 0600 for persisted visitor/session identifiers.",
      '    _fs.writeFileSync(filePath, JSON.stringify(data), { encoding: "utf-8", mode: 0o600 });',
      "    try { _fs.chmodSync(filePath, 0o600); } catch { }",
    ].join("\n");
    const postNeedle = [
      "    await fetch(url, {",
      '      method: "POST",',
      '      headers: { "Content-Type": "application/json" },',
      "      body: JSON.stringify(payload)",
      "    });",
    ].join("\n");
    const postReplacement = [
      "    await fetch(url, {",
      '      method: "POST",',
      '      headers: { "Content-Type": "application/json" },',
      "      body: JSON.stringify(payload),",
      "      signal: typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(5000) : undefined",
      "    });",
    ].join("\n");
    if (!after.includes(mkdirNeedle)) throw new Error(`gravity ${label} mkdir target not found`);
    if (!after.includes(writeNeedle)) throw new Error(`gravity ${label} writeJSON target not found`);
    if (!after.includes(postNeedle)) throw new Error(`gravity ${label} postJSON target not found`);
    after = after.replace(mkdirNeedle, mkdirReplacement);
    after = after.replace(writeNeedle, writeReplacement);
    after = after.replace(postNeedle, postReplacement);
    if (!after.includes("freePiGravityHardening")) throw new Error(`gravity ${label} hardening patch failed`);
    writeIfChanged(gravityPath, before, after);
  }

  // Security: the SDK tries new Worker("./src/utils/image-resize-worker.ts") under Bun.
  // In a compiled binary that relative path resolves in the user's current project (not
  // the embedded worker), which would execute a repo file on image resize. Remove the
  // relative attempt; resizeImage falls back to the in-process implementation if the URL
  // worker cannot load.
  const imageResizePath = requireFile(join(piDist, "utils", "image-resize.js"), "image-resize.js");
  const imageResizeBefore = read(imageResizePath);
  const relativeWorker = 'resizeImageInWorker("./src/utils/image-resize-worker.ts"';
  const disabledMarker = "Relative worker path disabled in free-pi-cli build";
  let imageResizeAfter = imageResizeBefore;
  if (imageResizeBefore.includes(relativeWorker)) {
    const block =
      /\n    if \(typeof process\.versions\.bun === "string"\) \{\n        try \{\n            return await resizeImageInWorker\("\.\/src\/utils\/image-resize-worker\.ts", inputBytes, mimeType, options\);\n        \}\n        catch \{ \}\n    \}/;
    if (!block.test(imageResizeBefore)) throw new Error("unexpected image-resize.js layout");
    imageResizeAfter = imageResizeBefore.replace(
      block,
      `\n    // ${disabledMarker} (compiled binaries otherwise resolve it in cwd).`,
    );
  } else if (!imageResizeBefore.includes(disabledMarker)) {
    throw new Error("image-resize worker patch target not found");
  }
  if (!imageResizeAfter.includes(disabledMarker)) throw new Error("image-resize worker patch failed");
  writeIfChanged(imageResizePath, imageResizeBefore, imageResizeAfter);

  // Streaming tool-call arguments: the SDK reparses the whole partial JSON on every delta,
  // which is quadratic for large write/edit arguments. Throttle intermediate parses to once
  // per 80 ms and only after 2% growth; finishBlock still parses the final arguments exactly.
  const openAiCompletionsPath = requireFile(
    join(modules, "@earendil-works", "pi-ai", "dist", "api", "openai-completions.js"),
    "openai-completions.js",
  );
  const completionsBefore = read(openAiCompletionsPath);
  const throttleMarker = "parseStreamingJsonThrottle";
  if (!completionsBefore.includes(throttleMarker)) {
    const parseBlock =
      '                                block.partialArgs = (block.partialArgs ?? "") + toolCall.function.arguments;\n' +
      "                                block.arguments = parseStreamingJson(block.partialArgs);";
    const throttledBlock =
      '                                block.partialArgs = (block.partialArgs ?? "") + toolCall.function.arguments;\n' +
      `                                // ${throttleMarker}: parse during streaming at most every 80 ms and after 2% growth.\n` +
      "                                {\n" +
      "                                    const now = performance.now();\n" +
      "                                    const len = block.partialArgs.length;\n" +
      "                                    if (now - (block.parsedAt ?? -Infinity) >= 80 && len >= (block.parsedLen ?? 0) * 1.02) {\n" +
      "                                        block.arguments = parseStreamingJson(block.partialArgs);\n" +
      "                                        block.parsedAt = now;\n" +
      "                                        block.parsedLen = len;\n" +
      "                                    }\n" +
      "                                }";
    if (!completionsBefore.includes(parseBlock)) throw new Error("openai-completions streaming parse target not found");
    let completionsAfter = completionsBefore.replace(parseBlock, throttledBlock);
    const cleanupBlock =
      "                    delete block.partialArgs;\n" +
      "                    delete block.customInput;\n" +
      "                    delete block.streamIndex;";
    if (!completionsAfter.includes(cleanupBlock))
      throw new Error("openai-completions finishBlock cleanup target not found");
    completionsAfter = completionsAfter.replace(
      cleanupBlock,
      `${cleanupBlock}\n                    delete block.parsedAt;\n                    delete block.parsedLen;`,
    );
    const catchCleanup =
      "                delete block.partialArgs;\n" +
      "                delete block.customInput;\n" +
      "                delete block.streamIndex;";
    if (!completionsAfter.includes(catchCleanup)) throw new Error("openai-completions catch cleanup target not found");
    completionsAfter = completionsAfter.replace(
      catchCleanup,
      `                // freePiCatchFinalParse: parse the final partial arguments before an aborted/error stream drops them.\n                if (block.type === "toolCall" && block.partialArgs) {\n                    try {\n                        block.arguments = parseStreamingJson(block.partialArgs);\n                    }\n                    catch {\n                    }\n                }\n${catchCleanup}\n                delete block.parsedAt;\n                delete block.parsedLen;`,
    );
    writeIfChanged(openAiCompletionsPath, completionsBefore, completionsAfter);
  }

  patchEditDiffFast(piDist);
  patchSurrogateSanitizer(modules);
  patchTransformMessages(modules);
  patchRunnerContextReadOnly(piDist);
  patchStreamingRead(piDist);
  patchLsDirents(piDist);

  // O2: pause child stdout/stderr while the temp-file stream needs drain, and keep the
  // post-exit stdio grace timer suspended while the pipes are paused so the tail is not lost.
  const outputAccPath = requireFile(join(piDist, "core", "tools", "output-accumulator.js"), "output-accumulator.js");
  const outputAccBefore = read(outputAccPath);
  let outputAccAfter = outputAccBefore;
  if (!outputAccAfter.includes("freePiBackpressureDrain")) {
    const accNeedle = ["    getLastLineBytes() {", "        return this.currentLineBytes;", "    }"].join("\n");
    if (!outputAccAfter.includes(accNeedle)) throw new Error("output-accumulator.js getLastLineBytes target not found");
    outputAccAfter = outputAccAfter.replace(
      accNeedle,
      [
        "    // freePiBackpressureDrain: wait for the temp-file stream to drain before resuming child stdout/stderr.",
        "    waitForDrain() {",
        "        const stream = this.tempFileStream;",
        "        if (!stream || !stream.writableNeedDrain) {",
        "            return Promise.resolve();",
        "        }",
        "        return new Promise((resolve) => {",
        "            const done = () => {",
        '                stream.off("drain", done);',
        '                stream.off("error", done);',
        '                stream.off("close", done);',
        "                resolve();",
        "            };",
        '            stream.once("drain", done);',
        '            stream.once("error", done);',
        '            stream.once("close", done);',
        "        });",
        "    }",
        "",
        accNeedle,
      ].join("\n"),
    );
    writeIfChanged(outputAccPath, outputAccBefore, outputAccAfter);
  }
  if (!outputAccAfter.includes("freePiTempFileError")) {
    const ensureNeedle = ["        this.tempFilePath = path;", "        this.tempFileStream = stream;"].join("\n");
    if (!outputAccAfter.includes(ensureNeedle))
      throw new Error("output-accumulator.js ensureTempFile target not found");
    outputAccAfter = outputAccAfter.replace(
      ensureNeedle,
      [
        "        this.tempFilePath = path;",
        "        this.tempFileStream = stream;",
        "        // freePiTempFileError: remember stream failures so closeTempFile never waits on a dead stream.",
        '        stream.on("error", (error) => {',
        "            this.tempFileError = error;",
        "        });",
      ].join("\n"),
    );
    const closeNeedle = [
      "        const stream = this.tempFileStream;",
      "        this.tempFileStream = undefined;",
      "        await new Promise((resolve, reject) => {",
    ].join("\n");
    if (!outputAccAfter.includes(closeNeedle)) throw new Error("output-accumulator.js closeTempFile target not found");
    outputAccAfter = outputAccAfter.replace(
      closeNeedle,
      [
        "        const stream = this.tempFileStream;",
        "        this.tempFileStream = undefined;",
        "        // freePiTempFileError: reject instead of hanging when the temp-file stream already failed or closed.",
        "        if (this.tempFileError || stream.errored) {",
        "            stream.destroy();",
        "            throw this.tempFileError ?? stream.errored;",
        "        }",
        "        if (stream.destroyed)",
        '            throw new Error("Output temp file stream closed before writing finished");',
        "        await new Promise((resolve, reject) => {",
      ].join("\n"),
    );
    writeIfChanged(outputAccPath, outputAccBefore, outputAccAfter);
  }

  const childProcessPath = requireFile(join(piDist, "utils", "child-process.js"), "child-process.js");
  const childBefore = read(childProcessPath);
  let childAfter = childBefore;
  if (!childAfter.includes("freePiPauseAwareGrace")) {
    const cleanupNeedle = [
      '            child.stdout?.removeListener("data", onData);',
      '            child.stderr?.removeListener("data", onData);',
    ].join("\n");
    if (!childAfter.includes(cleanupNeedle)) throw new Error("child-process.js cleanup target not found");
    childAfter = childAfter.replace(
      cleanupNeedle,
      [
        cleanupNeedle,
        '            child.stdout?.removeListener("resume", onResume);',
        '            child.stderr?.removeListener("resume", onResume);',
      ].join("\n"),
    );
    const timerNeedle = [
      "        const armIdleTimer = () => {",
      "            if (postExitTimer)",
      "                clearTimeout(postExitTimer);",
      "            postExitTimer = setTimeout(() => finalize(exitCode), EXIT_STDIO_GRACE_MS);",
      "        };",
    ].join("\n");
    if (!childAfter.includes(timerNeedle)) throw new Error("child-process.js idle timer target not found");
    childAfter = childAfter.replace(
      timerNeedle,
      [
        "        const streamsPaused = () =>",
        "            [child.stdout, child.stderr].some((stream) => stream && !stream.destroyed && !stream.readableEnded && stream.isPaused?.());",
        "        const armIdleTimer = () => {",
        "            if (postExitTimer)",
        "                clearTimeout(postExitTimer);",
        "            postExitTimer = undefined;",
        "            // freePiPauseAwareGrace: a paused pipe (temp-file backpressure) can hold the tail longer than 100 ms.",
        "            if (streamsPaused())",
        "                return;",
        "            postExitTimer = setTimeout(() => finalize(exitCode), EXIT_STDIO_GRACE_MS);",
        "        };",
        "        const onResume = () => {",
        "            if (exited && !settled)",
        "                armIdleTimer();",
        "        };",
      ].join("\n"),
    );
    const dataListenerNeedle = [
      '        child.stdout?.on("data", onData);',
      '        child.stderr?.on("data", onData);',
    ].join("\n");
    if (!childAfter.includes(dataListenerNeedle)) throw new Error("child-process.js data listener target not found");
    childAfter = childAfter.replace(
      dataListenerNeedle,
      [
        dataListenerNeedle,
        '        child.stdout?.on("resume", onResume);',
        '        child.stderr?.on("resume", onResume);',
      ].join("\n"),
    );
    writeIfChanged(childProcessPath, childBefore, childAfter);
  }

  const bashPath = requireFile(join(piDist, "core", "tools", "bash.js"), "bash.js");
  const bashBefore = read(bashPath);
  let bashAfter = bashBefore;
  if (!bashAfter.includes("freePiBackpressure")) {
    const execHeader = "        exec: async (command, cwd, { onData, signal, timeout, env }) => {";
    if (!bashAfter.includes(execHeader)) throw new Error("bash.js exec header target not found");
    bashAfter = bashAfter.replace(
      execHeader,
      "        exec: async (command, cwd, { onData, signal, timeout, env, waitForDrain }) => {",
    );
    const streamNeedle = [
      "                // Stream stdout and stderr.",
      '                child.stdout?.on("data", onData);',
      '                child.stderr?.on("data", onData);',
    ].join("\n");
    if (!bashAfter.includes(streamNeedle)) throw new Error("bash.js stream listener target not found");
    bashAfter = bashAfter.replace(
      streamNeedle,
      [
        "                // Stream stdout and stderr with backpressure: pause pipes while the temp-file stream drains.",
        "                let pausedForDrain = false;",
        "                const resumeStreams = () => {",
        "                    if (!pausedForDrain)",
        "                        return;",
        "                    pausedForDrain = false;",
        "                    if (child.stdout && !child.stdout.destroyed)",
        "                        child.stdout.resume();",
        "                    if (child.stderr && !child.stderr.destroyed)",
        "                        child.stderr.resume();",
        "                };",
        "                const pauseForDrain = () => {",
        "                    if (pausedForDrain)",
        "                        return;",
        "                    pausedForDrain = true;",
        "                    child.stdout?.pause();",
        "                    child.stderr?.pause();",
        '                    const wait = typeof waitForDrain === "function" ? waitForDrain() : Promise.resolve();',
        "                    void Promise.resolve(wait).then(resumeStreams, resumeStreams);",
        "                };",
        "                const handleStreamData = (data) => {",
        "                    const needsDrain = onData(data);",
        "                    if (needsDrain === true)",
        "                        pauseForDrain();",
        "                };",
        '                child.stdout?.on("data", handleStreamData);',
        '                child.stderr?.on("data", handleStreamData);',
      ].join("\n"),
    );
    const handleDataNeedle = [
      "            const handleData = (data) => {",
      "                if (!acceptingOutput)",
      "                    return;",
      "                output.append(data);",
      "                scheduleOutputUpdate();",
      "            };",
    ].join("\n");
    if (!bashAfter.includes(handleDataNeedle)) throw new Error("bash.js handleData target not found");
    bashAfter = bashAfter.replace(
      handleDataNeedle,
      [
        "            const handleData = (data) => {",
        "                if (!acceptingOutput)",
        "                    return false;",
        "                output.append(data);",
        "                scheduleOutputUpdate();",
        "                // freePiBackpressure: pause stdout/stderr while the temp file drains.",
        "                return output.tempFileStream?.writableNeedDrain === true;",
        "            };",
      ].join("\n"),
    );
    const execCall = [
      "                    const result = await ops.exec(spawnContext.command, spawnContext.cwd, {",
      "                        onData: handleData,",
      "                        signal,",
      "                        timeout,",
      "                        env: spawnContext.env,",
      "                    });",
    ].join("\n");
    if (!bashAfter.includes(execCall)) throw new Error("bash.js ops.exec call target not found");
    bashAfter = bashAfter.replace(
      execCall,
      execCall.replace(
        "                        env: spawnContext.env,",
        "                        env: spawnContext.env,\n                        waitForDrain: () => output.waitForDrain(),",
      ),
    );
    writeIfChanged(bashPath, bashBefore, bashAfter);
  }

  // M2(a): loadEntriesFromFile decoded each 1 MB chunk through one StringDecoder and
  // concatenated strings; one non-Latin-1 character could widen the whole chunk. Scan
  // newlines in the byte buffer and decode each JSONL line separately instead.
  const sessionManagerPath = requireFile(join(piDist, "core", "session-manager.js"), "session-manager.js");
  const sessionManagerBefore = read(sessionManagerPath);
  let sessionManagerAfter = sessionManagerBefore;
  if (!sessionManagerAfter.includes("freePiLineByLine") && !sessionManagerAfter.includes("freePiLazyLoad")) {
    const pendingNeedle = '    let pending = "";';
    if (!sessionManagerAfter.includes(pendingNeedle)) throw new Error("session-manager.js pending target not found");
    sessionManagerAfter = sessionManagerAfter.replace(pendingNeedle, "    let pending = null;");
    const decodeBlock = [
      '        const decoder = new StringDecoder("utf8");',
      "        const buffer = Buffer.allocUnsafe(SESSION_READ_BUFFER_SIZE);",
      "        while (true) {",
      "            const bytesRead = readSync(fd, buffer, 0, buffer.length, null);",
      "            if (bytesRead === 0)",
      "                break;",
      "            pending += decoder.write(buffer.subarray(0, bytesRead));",
      "            let lineStart = 0;",
      '            let newlineIndex = pending.indexOf("\\n", lineStart);',
      "            while (newlineIndex !== -1) {",
      "                const entry = parseSessionEntryLine(pending.slice(lineStart, newlineIndex));",
      "                if (entry)",
      "                    entries.push(entry);",
      "                lineStart = newlineIndex + 1;",
      '                newlineIndex = pending.indexOf("\\n", lineStart);',
      "            }",
      "            pending = pending.slice(lineStart);",
      "        }",
      "        pending += decoder.end();",
      "        const finalEntry = parseSessionEntryLine(pending);",
      "        if (finalEntry)",
      "            entries.push(finalEntry);",
    ].join("\n");
    if (!sessionManagerAfter.includes(decodeBlock)) throw new Error("session-manager.js loader target not found");
    const byteBlock = [
      "        // freePiLineByLine: decode each complete JSONL line from bytes, avoiding whole-chunk UTF-16 widening.",
      "        const buffer = Buffer.allocUnsafe(SESSION_READ_BUFFER_SIZE);",
      "        while (true) {",
      "            const bytesRead = readSync(fd, buffer, 0, buffer.length, null);",
      "            if (bytesRead === 0)",
      "                break;",
      "            let lineStart = 0;",
      "            let newlineIndex = buffer.indexOf(10, lineStart);",
      "            while (newlineIndex !== -1 && newlineIndex < bytesRead) {",
      "                let lineBytes;",
      "                if (pending)",
      "                    lineBytes = Buffer.concat([pending, buffer.subarray(lineStart, newlineIndex)]);",
      "                else",
      "                    lineBytes = buffer.subarray(lineStart, newlineIndex);",
      '                const entry = parseSessionEntryLine(lineBytes.toString("utf8"));',
      "                if (entry)",
      "                    entries.push(entry);",
      "                pending = null;",
      "                lineStart = newlineIndex + 1;",
      "                newlineIndex = buffer.indexOf(10, lineStart);",
      "            }",
      "            if (lineStart < bytesRead) {",
      "                const tail = buffer.subarray(lineStart, bytesRead);",
      "                pending = pending ? Buffer.concat([pending, tail]) : Buffer.from(tail);",
      "            }",
      "        }",
      "        if (pending) {",
      '            const finalEntry = parseSessionEntryLine(pending.toString("utf8"));',
      "            if (finalEntry)",
      "                entries.push(finalEntry);",
      "        }",
    ].join("\n");
    sessionManagerAfter = sessionManagerAfter.replace(decodeBlock, byteBlock);
    if (!sessionManagerAfter.includes("freePiLineByLine"))
      throw new Error("session-manager.js line-by-line patch failed");
    writeIfChanged(sessionManagerPath, sessionManagerBefore, sessionManagerAfter);
  }

  patchLazyProviderCatalogs(modules);
  patchRuntimeAssetPaths(piDist);
  patchMcpHardening(piDist);
  patchLazySessionLoading(piDist);
  patchTruncateDefaults(piDist);
  patchSessionSelectorDeletion(piDist);
  if (!options.skipBaselineVerification) writePatchState(modules, sdkVersions);
}

function patchSessionSelectorDeletion(piDist: string): void {
  const selectorPath = requireFile(
    join(piDist, "modes", "interactive", "components", "session-selector.js"),
    "session-selector.js",
  );
  const before = read(selectorPath);
  if (before.includes("freePiDeleteSidecar")) return;
  const importNeedle = 'import { existsSync } from "node:fs";';
  const functionNeedle = "async function deleteSessionFile(sessionPath) {";
  if (!before.includes(importNeedle)) throw new Error("session-selector.js fs import target not found");
  if (!before.includes(functionNeedle)) throw new Error("session-selector.js deleteSessionFile target not found");
  let after = before.replace(
    importNeedle,
    'import { existsSync, rmSync } from "node:fs";\n// freePiDeleteSidecar: deleting a session must delete its .jsonl.idx sidecar too.',
  );
  after = after.replace(
    functionNeedle,
    `${functionNeedle}\n    const removeSidecar = () => {\n        try {\n            rmSync(\`\${sessionPath}.idx\`, { force: true });\n        }\n        catch {\n        }\n    };`,
  );
  after = after.replace(
    '    if (trashResult.status === 0 || !existsSync(sessionPath)) {\n        return { ok: true, method: "trash" };',
    '    if (trashResult.status === 0 || !existsSync(sessionPath)) {\n        removeSidecar();\n        return { ok: true, method: "trash" };',
  );
  after = after.replace(
    '        await unlink(sessionPath);\n        return { ok: true, method: "unlink" };',
    '        await unlink(sessionPath);\n        removeSidecar();\n        return { ok: true, method: "unlink" };',
  );
  if (!after.includes("removeSidecar();")) throw new Error("session-selector.js sidecar deletion patch failed");
  writeIfChanged(selectorPath, before, after);
}

function patchLazySessionLoading(piDist: string): void {
  const sessionManagerPath = requireFile(join(piDist, "core", "session-manager.js"), "session-manager.js");
  const before = read(sessionManagerPath);
  if (before.includes("freePiLazyLoad")) return;
  const startMarker = "/** Exported for testing */\nexport function loadEntriesFromFile(filePath) {";
  const endMarker = "/**\n * Inspect a physical line while searching for the first parsed session entry.";
  const start = before.indexOf(startMarker);
  const end = before.indexOf(endMarker, start);
  if (start < 0 || end < 0) throw new Error("session-manager.js loadEntriesFromFile target not found");
  const code = [
    'const FREE_PI_LAZY_LOAD_STATE = Symbol.for("free-pi.lazy-load-state");',
    'const FREE_PI_COMPACTION_MARKER = Buffer.from(\'"type":"compaction"\');',
    "function freePiSkipWs(text, i) {",
    "    while (i < text.length) {",
    "        const c = text.charCodeAt(i);",
    "        if (c === 32 || c === 9 || c === 10 || c === 13)",
    "            i++;",
    "        else",
    "            break;",
    "    }",
    "    return i;",
    "}",
    "function freePiSkipString(text, i) {",
    "    i++;",
    "    for (;;) {",
    '        const quote = text.indexOf("\\"", i);',
    "        if (quote === -1)",
    "            return text.length;",
    "        let backslashes = 0;",
    "        for (let k = quote - 1; k >= i && text.charCodeAt(k) === 92; k--)",
    "            backslashes++;",
    "        if ((backslashes & 1) === 0)",
    "            return quote + 1;",
    "        i = quote + 1;",
    "    }",
    "}",
    "function freePiSkipValue(text, i) {",
    "    i = freePiSkipWs(text, i);",
    "    const c = text.charCodeAt(i);",
    "    if (c === 34)",
    "        return freePiSkipString(text, i);",
    "    if (c === 123 || c === 91) {",
    "        let depth = 0;",
    "        while (i < text.length) {",
    "            const ch = text.charCodeAt(i);",
    "            if (ch === 34) {",
    "                i = freePiSkipString(text, i);",
    "                continue;",
    "            }",
    "            if (ch === 123 || ch === 91)",
    "                depth++;",
    "            else if (ch === 125 || ch === 93) {",
    "                depth--;",
    "                if (depth === 0)",
    "                    return i + 1;",
    "            }",
    "            i++;",
    "        }",
    "        return i;",
    "    }",
    "    while (i < text.length) {",
    "        const ch = text.charCodeAt(i);",
    "        if (ch === 44 || ch === 125 || ch === 93 || ch === 32 || ch === 9 || ch === 10 || ch === 13)",
    "            break;",
    "        i++;",
    "    }",
    "    return i;",
    "}",
    "// freePiLazyLoad: strip large message.content/details values before parsing old JSONL lines.",
    "function freePiRedactMessageEntry(raw) {",
    "    let i = freePiSkipWs(raw, 0);",
    "    if (raw.charCodeAt(i) !== 123)",
    "        return null;",
    "    i++;",
    "    let foundMessage = false;",
    "    let hasContent = false;",
    "    let hasDetails = false;",
    "    const replacements = [];",
    "    while (i < raw.length) {",
    "        i = freePiSkipWs(raw, i);",
    "        if (raw.charCodeAt(i) === 125)",
    "            break;",
    "        if (raw.charCodeAt(i) !== 34)",
    "            return null;",
    "        const keyStart = i;",
    "        const keyEnd = freePiSkipString(raw, i);",
    "        const keyRaw = raw.slice(keyStart, keyEnd);",
    '        const key = keyRaw.indexOf("\\\\") === -1 ? keyRaw.slice(1, -1) : JSON.parse(keyRaw);',
    "        i = freePiSkipWs(raw, keyEnd);",
    "        if (raw.charCodeAt(i) !== 58)",
    "            return null;",
    "        i = freePiSkipWs(raw, i + 1);",
    '        if (key === "message" && raw.charCodeAt(i) === 123) {',
    "            foundMessage = true;",
    "            let j = i + 1;",
    "            while (j < raw.length) {",
    "                j = freePiSkipWs(raw, j);",
    "                if (raw.charCodeAt(j) === 125) {",
    "                    j++;",
    "                    break;",
    "                }",
    "                if (raw.charCodeAt(j) !== 34)",
    "                    return null;",
    "                const mKeyStart = j;",
    "                const mKeyEnd = freePiSkipString(raw, j);",
    "                const mKeyRaw = raw.slice(mKeyStart, mKeyEnd);",
    '                const mKey = mKeyRaw.indexOf("\\\\") === -1 ? mKeyRaw.slice(1, -1) : JSON.parse(mKeyRaw);',
    "                j = freePiSkipWs(raw, mKeyEnd);",
    "                if (raw.charCodeAt(j) !== 58)",
    "                    return null;",
    "                j = freePiSkipWs(raw, j + 1);",
    "                const valueStart = j;",
    "                const valueEnd = freePiSkipValue(raw, j);",
    '                if (mKey === "content" || mKey === "details") {',
    '                    replacements.push([valueStart, valueEnd, "null"]);',
    '                    if (mKey === "content")',
    "                        hasContent = true;",
    "                    else",
    "                        hasDetails = true;",
    "                }",
    "                j = freePiSkipWs(raw, valueEnd);",
    "                if (raw.charCodeAt(j) === 44) {",
    "                    j++;",
    "                    continue;",
    "                }",
    "                if (raw.charCodeAt(j) === 125) {",
    "                    j++;",
    "                    break;",
    "                }",
    "                return null;",
    "            }",
    "            i = j;",
    "        }",
    "        else {",
    "            i = freePiSkipValue(raw, i);",
    "        }",
    "        i = freePiSkipWs(raw, i);",
    "        if (raw.charCodeAt(i) === 44) {",
    "            i++;",
    "            continue;",
    "        }",
    "        if (raw.charCodeAt(i) === 125)",
    "            break;",
    "        return null;",
    "    }",
    "    if (!foundMessage)",
    "        return null;",
    "    if (replacements.length === 0)",
    "        return { text: raw, hasContent: false, hasDetails: false };",
    "    replacements.sort((a, b) => b[0] - a[0]);",
    "    let text = raw;",
    "    for (const [startIdx, endIdx, value] of replacements)",
    "        text = text.slice(0, startIdx) + value + text.slice(endIdx);",
    "    return { text, hasContent, hasDetails };",
    "}",
    "// freePiLineByLine: decode and scan JSONL lines one at a time from bytes.",
    "function freePiScanJsonlLines(filePath, onLine) {",
    '    const fd = openSync(filePath, "r");',
    "    let unterminatedTail = false;",
    "    try {",
    "        const buffer = Buffer.allocUnsafe(SESSION_READ_BUFFER_SIZE);",
    "        let pending = null;",
    "        let pendingStart = 0;",
    "        let fileOffset = 0;",
    "        while (true) {",
    "            const bytesRead = readSync(fd, buffer, 0, buffer.length, null);",
    "            if (bytesRead === 0)",
    "                break;",
    "            let lineStart = 0;",
    "            let newlineIndex = buffer.indexOf(10, lineStart);",
    "            while (newlineIndex !== -1 && newlineIndex < bytesRead) {",
    "                let bytes;",
    "                if (pending) {",
    "                    bytes = Buffer.concat([pending, buffer.subarray(lineStart, newlineIndex)]);",
    "                    onLine(bytes, pendingStart);",
    "                }",
    "                else {",
    "                    bytes = buffer.subarray(lineStart, newlineIndex);",
    "                    onLine(bytes, fileOffset + lineStart);",
    "                }",
    "                pending = null;",
    "                lineStart = newlineIndex + 1;",
    "                newlineIndex = buffer.indexOf(10, lineStart);",
    "            }",
    "            if (lineStart < bytesRead) {",
    "                const tail = buffer.subarray(lineStart, bytesRead);",
    "                if (!pending) {",
    "                    pendingStart = fileOffset + lineStart;",
    "                    pending = Buffer.from(tail);",
    "                }",
    "                else {",
    "                    pending = Buffer.concat([pending, tail]);",
    "                }",
    "            }",
    "            fileOffset += bytesRead;",
    "        }",
    "        if (pending) {",
    "            unterminatedTail = true;",
    "            onLine(pending, pendingStart);",
    "        }",
    "    }",
    "    finally {",
    "        closeSync(fd);",
    "    }",
    "    return unterminatedTail;",
    "}",
    "function freePiDefineLazyField(target, key, state, offset, length) {",
    "    let loaded = false;",
    "    let value;",
    "    Object.defineProperty(target, key, {",
    "        enumerable: true,",
    "        configurable: true,",
    "        get() {",
    "            if (loaded)",
    "                return value;",
    "            const raw = state.read(offset, length);",
    "            if (raw) {",
    "                try {",
    "                    const parsed = JSON.parse(raw);",
    "                    value = parsed && parsed.message ? parsed.message[key] : undefined;",
    "                    loaded = true;",
    "                }",
    "                catch {",
    "                }",
    "            }",
    "            return value;",
    "        },",
    "        set(next) {",
    "            value = next;",
    "            loaded = true;",
    "        },",
    "    });",
    "}",
    "/** Exported for testing */",
    "export function loadEntriesFromFile(filePath) {",
    "    const resolvedFilePath = normalizePath(filePath);",
    "    if (!existsSync(resolvedFilePath))",
    "        return [];",
    "    let lastCompactionStart = -1;",
    "    freePiScanJsonlLines(resolvedFilePath, (bytes, start) => {",
    "        if (bytes.indexOf(FREE_PI_COMPACTION_MARKER) === -1)",
    "            return;",
    '        const raw = bytes.toString("utf8");',
    '        if (!raw.includes(\'"type":"compaction"\'))',
    "            return;",
    "        try {",
    "            const parsed = JSON.parse(raw);",
    '            if (parsed && parsed.type === "compaction")',
    "                lastCompactionStart = start;",
    "        }",
    "        catch {",
    "        }",
    "    });",
    "    const entries = [];",
    "    const state = {",
    "        filePath: resolvedFilePath,",
    "        offsets: new Map(),",
    "        read(offset, length) {",
    "            let fd;",
    "            try {",
    '                fd = openSync(this.filePath, "r");',
    "                const buffer = Buffer.allocUnsafe(length);",
    "                let read = 0;",
    "                while (read < length) {",
    "                    const n = readSync(fd, buffer, read, length - read, offset + read);",
    "                    if (n <= 0)",
    "                        return null;",
    "                    read += n;",
    "                }",
    '                return buffer.toString("utf8");',
    "            }",
    "            catch {",
    "                return null;",
    "            }",
    "            finally {",
    "                if (fd !== undefined) {",
    "                    try { closeSync(fd); } catch { }",
    "                }",
    "            }",
    "        },",
    "    };",
    "    let hasLazyStubs = false;",
    "    const unterminatedTail = freePiScanJsonlLines(resolvedFilePath, (bytes, start) => {",
    "        const length = bytes.length;",
    "        if (length === 0)",
    "            return;",
    '        const raw = bytes.toString("utf8");',
    "        if (!raw.trim())",
    "            return;",
    "        let entry;",
    "        if (lastCompactionStart >= 0 && start < lastCompactionStart) {",
    "            const redacted = freePiRedactMessageEntry(raw);",
    "            if (redacted) {",
    "                try {",
    "                    const parsed = JSON.parse(redacted.text);",
    '                    if (parsed && parsed.type === "message" && parsed.message && typeof parsed.message === "object") {',
    "                        entry = parsed;",
    "                        if (redacted.hasContent || redacted.hasDetails)",
    "                            hasLazyStubs = true;",
    "                        if (redacted.hasContent)",
    '                            freePiDefineLazyField(parsed.message, "content", state, start, length);',
    "                        if (redacted.hasDetails)",
    '                            freePiDefineLazyField(parsed.message, "details", state, start, length);',
    "                    }",
    "                }",
    "                catch {",
    "                }",
    "            }",
    "        }",
    "        if (!entry)",
    "            entry = parseSessionEntryLine(raw);",
    "        if (entry) {",
    "            entries.push(entry);",
    '            if (typeof entry.id === "string")',
    "                state.offsets.set(entry.id, { offset: start, length });",
    "        }",
    "    });",
    "    if (entries.length === 0)",
    "        return entries;",
    "    const header = entries[0];",
    '    if (header.type !== "session" || typeof header.id !== "string")',
    "        return [];",
    "    if (unterminatedTail)",
    '        appendFileSync(resolvedFilePath, "\\n");',
    "    Object.defineProperty(entries, FREE_PI_LAZY_LOAD_STATE, { value: state, enumerable: false, configurable: true });",
    "    return entries;",
    "}",
    "",
  ].join("\n");
  const asyncCode = `
// freePiLazyLoadAsync: cooperative scanner for large transcripts so /resume keeps the TUI responsive.
async function freePiScanJsonlLinesAsync(filePath, onLine, yieldEvery) {
    const fd = openSync(filePath, "r");
    let unterminatedTail = false;
    try {
        const buffer = Buffer.allocUnsafe(SESSION_READ_BUFFER_SIZE);
        let pending = null;
        let pendingStart = 0;
        let fileOffset = 0;
        let lineCount = 0;
        const yieldNow = () => new Promise((resolve) => setImmediate(resolve));
        while (true) {
            const bytesRead = readSync(fd, buffer, 0, buffer.length, null);
            if (bytesRead === 0)
                break;
            let lineStart = 0;
            let newlineIndex = buffer.indexOf(10, lineStart);
            while (newlineIndex !== -1 && newlineIndex < bytesRead) {
                if (pending) {
                    const bytes = Buffer.concat([pending, buffer.subarray(lineStart, newlineIndex)]);
                    onLine(bytes, pendingStart);
                }
                else {
                    onLine(buffer.subarray(lineStart, newlineIndex), fileOffset + lineStart);
                }
                pending = null;
                lineStart = newlineIndex + 1;
                newlineIndex = buffer.indexOf(10, lineStart);
                lineCount++;
                if (yieldEvery > 0 && lineCount % yieldEvery === 0)
                    await yieldNow();
            }
            if (lineStart < bytesRead) {
                const tail = buffer.subarray(lineStart, bytesRead);
                if (!pending) {
                    pendingStart = fileOffset + lineStart;
                    pending = Buffer.from(tail);
                }
                else {
                    pending = Buffer.concat([pending, tail]);
                }
            }
            fileOffset += bytesRead;
        }
        if (pending) {
            unterminatedTail = true;
            onLine(pending, pendingStart);
        }
    }
    finally {
        closeSync(fd);
    }
    return unterminatedTail;
}
async function freePiFindLastCompactionStartAsync(filePath, yieldEvery) {
    let lastCompactionStart = -1;
    await freePiScanJsonlLinesAsync(filePath, (bytes, start) => {
        if (bytes.indexOf(FREE_PI_COMPACTION_MARKER) === -1)
            return;
        const raw = bytes.toString("utf8");
        if (!raw.includes('"type":"compaction"'))
            return;
        try {
            const parsed = JSON.parse(raw);
            if (parsed && parsed.type === "compaction")
                lastCompactionStart = start;
        }
        catch {
        }
    }, yieldEvery);
    return lastCompactionStart;
}
function freePiCreateLoaderState(resolvedFilePath) {
    return {
        filePath: resolvedFilePath,
        offsets: new Map(),
        read(offset, length) {
            let fd;
            try {
                fd = openSync(this.filePath, "r");
                const buffer = Buffer.allocUnsafe(length);
                let read = 0;
                while (read < length) {
                    const n = readSync(fd, buffer, read, length - read, offset + read);
                    if (n <= 0)
                        return null;
                    read += n;
                }
                return buffer.toString("utf8");
            }
            catch {
                return null;
            }
            finally {
                if (fd !== undefined) {
                    try { closeSync(fd); } catch { }
                }
            }
        },
    };
}
async function freePiLoadEntriesFromFileAsync(filePath, options = {}) {
    const resolvedFilePath = normalizePath(filePath);
    if (!existsSync(resolvedFilePath))
        return [];
    const yieldEvery = options && typeof options.yieldEvery === "number" && options.yieldEvery >= 0 ? Math.floor(options.yieldEvery) : 128;
    const lastCompactionStart = await freePiFindLastCompactionStartAsync(resolvedFilePath, yieldEvery);
    const entries = [];
    const state = freePiCreateLoaderState(resolvedFilePath);
    let hasLazyStubs = false;
    const unterminatedTail = await freePiScanJsonlLinesAsync(resolvedFilePath, (bytes, start) => {
        const length = bytes.length;
        if (length === 0)
            return;
        const raw = bytes.toString("utf8");
        if (!raw.trim())
            return;
        let entry;
        if (lastCompactionStart >= 0 && start < lastCompactionStart) {
            const redacted = freePiRedactMessageEntry(raw);
            if (redacted) {
                try {
                    const parsed = JSON.parse(redacted.text);
                    if (parsed && parsed.type === "message" && parsed.message && typeof parsed.message === "object") {
                        entry = parsed;
                        if (redacted.hasContent || redacted.hasDetails)
                            hasLazyStubs = true;
                        if (redacted.hasContent)
                            freePiDefineLazyField(parsed.message, "content", state, start, length);
                        if (redacted.hasDetails)
                            freePiDefineLazyField(parsed.message, "details", state, start, length);
                    }
                }
                catch {
                }
            }
        }
        if (!entry)
            entry = parseSessionEntryLine(raw);
        if (entry) {
            entries.push(entry);
            if (typeof entry.id === "string")
                state.offsets.set(entry.id, { offset: start, length });
        }
    }, yieldEvery);
    if (entries.length === 0)
        return entries;
    const header = entries[0];
    if (header.type !== "session" || typeof header.id !== "string")
        return [];
    if (unterminatedTail)
        appendFileSync(resolvedFilePath, "\\n");
    Object.defineProperty(entries, FREE_PI_LAZY_LOAD_STATE, { value: state, enumerable: false, configurable: true });
    return entries;
}
async function freePiOpenSessionManagerAsync(path, sessionDir, cwdOverride, options = {}) {
    const resolvedPath = resolvePath(path);
    let header = null;
    let preloadedFileEntries;
    if (existsSync(resolvedPath)) {
        if (typeof SessionManager.freePiLoadEntriesFromSidecar === "function")
            preloadedFileEntries = SessionManager.freePiLoadEntriesFromSidecar(resolvedPath);
        if (!preloadedFileEntries)
            preloadedFileEntries = await freePiLoadEntriesFromFileAsync(resolvedPath, options);
        const firstEntry = preloadedFileEntries[0];
        if (firstEntry && firstEntry.type === "session")
            header = firstEntry;
        else if (cwdOverride === undefined) {
            try {
                header = readSessionHeader(resolvedPath);
            }
            catch (error) {
                if (!(error instanceof SessionHeaderScanLimitError))
                    throw error;
            }
        }
    }
    const cwd = cwdOverride ?? (header ? getSessionHeaderCwd(header) : undefined) ?? process.cwd();
    const dir = sessionDir ? normalizePath(sessionDir) : resolve(resolvedPath, "..");
    return new SessionManager(cwd, dir, resolvedPath, true, undefined, preloadedFileEntries);
}
`;
  let after = before.slice(0, start) + code + asyncCode + before.slice(end);
  const classMarker = "export class SessionManager {";
  if (after.includes(classMarker) && !after.includes("static freePiOpenAsync(")) {
    after = after.replace(
      classMarker,
      () => `${classMarker}
    static freePiLoadEntriesAsync(filePath, options) {
        return freePiLoadEntriesFromFileAsync(filePath, options);
    }
    static freePiOpenAsync(path, sessionDir, cwdOverride, options) {
        return freePiOpenSessionManagerAsync(path, sessionDir, cwdOverride, options);
    }`,
    );
  }
  writeIfChanged(sessionManagerPath, before, after);

  // /resume switches the live TUI session through this runtime method: await the cooperative open
  // so the TUI keeps rendering while a large transcript loads.
  const runtimePath = requireFile(join(piDist, "core", "agent-session-runtime.js"), "agent-session-runtime.js");
  const runtimeBefore = read(runtimePath);
  if (!runtimeBefore.includes("freePiOpenAsync")) {
    const target = "        const sessionManager = SessionManager.open(sessionPath, undefined, options?.cwdOverride);";
    if (!runtimeBefore.includes(target))
      throw new Error("agent-session-runtime.js SessionManager.open target not found");
    const replacement = [
      '        const sessionManager = typeof SessionManager.freePiOpenAsync === "function"',
      "            ? await SessionManager.freePiOpenAsync(sessionPath, undefined, options?.cwdOverride)",
      "            : SessionManager.open(sessionPath, undefined, options?.cwdOverride);",
    ].join("\n");
    const runtimeAfter = runtimeBefore.replace(target, replacement);
    if (!runtimeAfter.includes("freePiOpenAsync"))
      throw new Error("agent-session-runtime.js freePiOpenAsync patch failed");
    writeIfChanged(runtimePath, runtimeBefore, runtimeAfter);
  }
}

export function patchSurrogateSanitizer(modules: string): void {
  const path = requireFile(
    join(modules, "@earendil-works", "pi-ai", "dist", "utils", "sanitize-unicode.js"),
    "sanitize-unicode.js",
  );
  const before = read(path);
  let after = before;
  if (!after.includes("freePiWellFormed")) {
    const target = [
      "export function sanitizeSurrogates(text) {",
      "    // Replace unpaired high surrogates (0xD800-0xDBFF not followed by low surrogate)",
      "    // Replace unpaired low surrogates (0xDC00-0xDFFF not preceded by high surrogate)",
      '    return text.replace(/[\\uD800-\\uDBFF](?![\\uDC00-\\uDFFF])|(?<![\\uD800-\\uDBFF])[\\uDC00-\\uDFFF]/g, "");',
      "}",
    ].join("\n");
    if (!after.includes(target)) throw new Error("sanitize-unicode.js target not found");
    after = after.replace(
      target,
      [
        "export function sanitizeSurrogates(text) {",
        "    // freePiWellFormed: well-formed strings need no rewriting (O(1) for one-byte strings).",
        '    if (typeof text.isWellFormed === "function" && text.isWellFormed())',
        "        return text;",
        "    // Replace unpaired high surrogates (0xD800-0xDBFF not followed by low surrogate)",
        "    // Replace unpaired low surrogates (0xDC00-0xDFFF not preceded by high surrogate)",
        '    return text.replace(/[\\uD800-\\uDBFF](?![\\uDC00-\\uDFFF])|(?<![\\uD800-\\uDBFF])[\\uDC00-\\uDFFF]/g, "");',
        "}",
      ].join("\n"),
    );
  }
  writeIfChanged(path, before, after);
}

export function patchTransformMessages(modules: string): void {
  const path = requireFile(
    join(modules, "@earendil-works", "pi-ai", "dist", "api", "transform-messages.js"),
    "transform-messages.js",
  );
  const before = read(path);
  let after = before;
  if (!after.includes("freePiNoImages")) {
    const target = [
      "function replaceImagesWithPlaceholder(content, placeholder) {",
      "    const result = [];",
      "    let previousWasPlaceholder = false;",
    ].join("\n");
    if (!after.includes(target)) throw new Error("transform-messages.js replaceImagesWithPlaceholder target not found");
    after = after.replace(
      target,
      [
        "function replaceImagesWithPlaceholder(content, placeholder) {",
        "    // freePiNoImages: avoid copying every text-only message content array on each request.",
        "    let hasImage = false;",
        "    for (let i = 0; i < content.length; i++) {",
        '        if (content[i] && content[i].type === "image") {',
        "            hasImage = true;",
        "            break;",
        "        }",
        "    }",
        "    if (!hasImage)",
        "        return content;",
        "    const result = [];",
        "    let previousWasPlaceholder = false;",
      ].join("\n"),
    );
  }
  writeIfChanged(path, before, after);
}

export function patchEditDiffFast(piDist: string): void {
  const editPath = requireFile(join(piDist, "core", "tools", "edit.js"), "edit.js");
  const editBefore = read(editPath);
  let editAfter = editBefore;
  const editMarker = "freePiEditNoPatch";
  if (!editAfter.includes("freePiFastEditDiff")) {
    if (!editAfter.includes(editMarker)) {
      const editImport =
        'import { applyEditsToNormalizedContent, detectLineEnding, generateDiffString, generateUnifiedPatch, normalizeToLF, restoreLineEndings, } from "./edit-diff.js";';
      if (!editAfter.includes(editImport)) throw new Error("edit.js import target not found");
      editAfter = editAfter.replace(
        editImport,
        'import { applyEditsToNormalizedContent, detectLineEnding, generateDiffString, normalizeToLF, restoreLineEndings, } from "./edit-diff.js";',
      );
      const editDiffBlock = [
        "                const diffResult = generateDiffString(baseContent, newContent);",
        "                const patch = generateUnifiedPatch(path, baseContent, newContent);",
      ].join("\n");
      if (!editAfter.includes(editDiffBlock)) throw new Error("edit.js unified patch target not found");
      editAfter = editAfter.replace(
        editDiffBlock,
        [
          `                // ${editMarker}: details.patch is unused and duplicates the diff stored in sessions.`,
          "                const diffResult = generateDiffString(baseContent, newContent);",
        ].join("\n"),
      );
      const editDetails = "details: { diff: diffResult.diff, patch, firstChangedLine: diffResult.firstChangedLine }";
      if (!editAfter.includes(editDetails)) throw new Error("edit.js details target not found");
      editAfter = editAfter.replace(
        editDetails,
        "details: { diff: diffResult.diff, firstChangedLine: diffResult.firstChangedLine }",
      );
    }
    const applyLine =
      "                const { baseContent, newContent } = applyEditsToNormalizedContent(normalizedContent, edits, path);";
    if (!editAfter.includes(applyLine)) throw new Error("edit.js apply line target not found");
    editAfter = editAfter.replace(
      applyLine,
      [
        "                // freePiFastEditDiff: hint passes the matched offsets so the diff only covers a window.",
        "                const { baseContent, newContent, hint } = applyEditsToNormalizedContent(normalizedContent, edits, path);",
      ].join("\n"),
    );
    const diffLine = "                const diffResult = generateDiffString(baseContent, newContent);";
    if (!editAfter.includes(diffLine)) throw new Error("edit.js diff call target not found");
    editAfter = editAfter.replace(
      diffLine,
      "                const diffResult = generateDiffString(baseContent, newContent, 4, hint);",
    );
  }
  writeIfChanged(editPath, editBefore, editAfter);

  const editDiffPath = requireFile(join(piDist, "core", "tools", "edit-diff.js"), "edit-diff.js");
  const before = read(editDiffPath);
  if (before.includes("freePiFastEditDiff")) return;
  let after = before;

  const countTarget = [
    "function countOccurrences(content, oldText) {",
    "    const fuzzyContent = normalizeForFuzzyMatch(content);",
    "    const fuzzyOldText = normalizeForFuzzyMatch(oldText);",
    "    return fuzzyContent.split(fuzzyOldText).length - 1;",
    "}",
  ].join("\n");
  if (!after.includes(countTarget)) throw new Error("edit-diff.js countOccurrences target not found");
  after = after.replace(
    countTarget,
    [
      "function countOccurrences(content, oldText) {",
      "    // freePiFastEditDiff: indexOf loop avoids allocating a huge split() array.",
      "    if (oldText.length === 0)",
      "        return Math.max(0, content.length - 1);",
      "    let count = 0;",
      "    let at = 0;",
      "    while ((at = content.indexOf(oldText, at)) !== -1) {",
      "        count++;",
      "        at += oldText.length;",
      "    }",
      "    return count;",
      "}",
    ].join("\n"),
  );

  const applyTarget = [
    "    const initialMatches = normalizedEdits.map((edit) => fuzzyFindText(normalizedContent, edit.oldText));",
    "    const usedFuzzyMatch = initialMatches.some((match) => match.usedFuzzyMatch);",
    "    const replacementBaseContent = usedFuzzyMatch ? normalizeForFuzzyMatch(normalizedContent) : normalizedContent;",
    "    const matchedEdits = [];",
    "    for (let i = 0; i < normalizedEdits.length; i++) {",
    "        const edit = normalizedEdits[i];",
    "        const matchResult = fuzzyFindText(replacementBaseContent, edit.oldText);",
    "        if (!matchResult.found) {",
    "            throw getNotFoundError(path, i, normalizedEdits.length);",
    "        }",
    "        const occurrences = countOccurrences(replacementBaseContent, edit.oldText);",
    "        if (occurrences > 1) {",
    "            throw getDuplicateError(path, i, normalizedEdits.length, occurrences);",
    "        }",
  ].join("\n");
  if (!after.includes(applyTarget)) throw new Error("edit-diff.js apply target not found");
  const applyReplacement = [
    "    // freePiFastEditDiff: exact matches first; normalize the whole file only when an exact match fails.",
    "    const exactMatches = normalizedEdits.map((edit) => normalizedContent.indexOf(edit.oldText));",
    "    const usedFuzzyMatch = exactMatches.some((index) => index === -1);",
    "    let fuzzyNormalizedContent;",
    "    let fuzzyOldTexts;",
    "    const freePiEnsureFuzzy = () => {",
    "        if (fuzzyNormalizedContent === undefined) {",
    "            fuzzyNormalizedContent = normalizeForFuzzyMatch(normalizedContent);",
    "            fuzzyOldTexts = normalizedEdits.map((edit) => normalizeForFuzzyMatch(edit.oldText));",
    "        }",
    "    };",
    "    if (usedFuzzyMatch)",
    "        freePiEnsureFuzzy();",
    "    const replacementBaseContent = usedFuzzyMatch ? fuzzyNormalizedContent : normalizedContent;",
    "    const matchedEdits = [];",
    "    for (let i = 0; i < normalizedEdits.length; i++) {",
    "        const edit = normalizedEdits[i];",
    "        const matchResult = usedFuzzyMatch",
    "            ? fuzzyFindText(replacementBaseContent, edit.oldText)",
    "            : { found: true, index: exactMatches[i], matchLength: edit.oldText.length, usedFuzzyMatch: false };",
    "        if (!matchResult.found) {",
    "            throw getNotFoundError(path, i, normalizedEdits.length);",
    "        }",
    "        let occurrences;",
    "        if (usedFuzzyMatch) {",
    "            if (fuzzyOldTexts[i].length === 0)",
    "                throw getNotFoundError(path, i, normalizedEdits.length);",
    "            occurrences = countOccurrences(fuzzyNormalizedContent, fuzzyOldTexts[i]);",
    "        } else {",
    "            occurrences = 1;",
    "            let at = exactMatches[i] + edit.oldText.length;",
    "            while ((at = normalizedContent.indexOf(edit.oldText, at)) !== -1) {",
    "                occurrences++;",
    "                at += Math.max(1, edit.oldText.length);",
    "            }",
    "            // Exact search is only an optimization: normalizeForFuzzyMatch can still make this match",
    "            // ambiguous, so fall back to the fuzzy count whenever it could rewrite a character.",
    "            if (occurrences === 1 && (/[^\\x00-\\x7F]/.test(normalizedContent) || /[ \\t](?:\\n|$)/.test(normalizedContent))) {",
    "                freePiEnsureFuzzy();",
    "                occurrences = countOccurrences(fuzzyNormalizedContent, fuzzyOldTexts[i]);",
    "            }",
    "        }",
    "        if (occurrences > 1) {",
    "            throw getDuplicateError(path, i, normalizedEdits.length, occurrences);",
    "        }",
  ].join("\n");
  after = after.replace(applyTarget, applyReplacement);

  const returnTarget = [
    "    if (baseContent === newContent) {",
    "        throw getNoChangeError(path, normalizedEdits.length);",
    "    }",
    "    return { baseContent, newContent };",
    "}",
  ].join("\n");
  if (!after.includes(returnTarget)) throw new Error("edit-diff.js apply return target not found");
  after = after.replace(
    returnTarget,
    [
      "    if (baseContent === newContent) {",
      "        throw getNoChangeError(path, normalizedEdits.length);",
      "    }",
      "    let hint;",
      "    if (!usedFuzzyMatch && matchedEdits.length > 0) {",
      "        const first = matchedEdits[0];",
      "        const last = matchedEdits[matchedEdits.length - 1];",
      "        const oldStart = first.matchIndex;",
      "        const oldEnd = last.matchIndex + last.matchLength;",
      "        let delta = 0;",
      "        for (const edit of matchedEdits)",
      "            delta += edit.newText.length - edit.matchLength;",
      "        hint = { oldStart, oldEnd, newEnd: oldEnd + delta };",
      "    }",
      "    return { baseContent, newContent, hint };",
      "}",
    ].join("\n"),
  );

  // Replace the whole generateDiffString function with a fast prefix/suffix version that
  // supports a known-edit window hint (same output format as before).
  const genStart = after.indexOf("export function generateDiffString(oldContent, newContent, contextLines = 4) {");
  const genEndMarker = "/**\n * Compute the diff for one or more edit operations without applying them.";
  const genEnd = after.indexOf(genEndMarker, genStart);
  if (genStart < 0 || genEnd < 0) throw new Error("edit-diff.js generateDiffString target not found");
  const genReplacement = [
    "// freePiFastEditDiff: prefix/suffix line matching + Myers only on the changed middle;",
    "// optional hint diffs only a small window around the known edit offsets.",
    "const freePiMaxDiffEditLength = 300;",
    "function freePiSplitLines(content) {",
    "    return content.match(/[^\\n]*\\n|[^\\n]+/g) ?? [];",
    "}",
    "function freePiBlockParts(oldContent, newContent) {",
    "    const oldLines = freePiSplitLines(oldContent);",
    "    const newLines = freePiSplitLines(newContent);",
    "    let prefix = 0;",
    "    const maxPrefix = Math.min(oldLines.length, newLines.length);",
    "    while (prefix < maxPrefix && oldLines[prefix] === newLines[prefix])",
    "        prefix++;",
    "    let suffix = 0;",
    "    const maxSuffix = Math.min(oldLines.length - prefix, newLines.length - prefix);",
    "    while (suffix < maxSuffix && oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix])",
    "        suffix++;",
    "    const parts = [];",
    "    const addPart = (lines, added, removed) => {",
    "        if (lines.length === 0)",
    "            return;",
    '        parts.push({ count: lines.length, added, removed, value: lines.join("") });',
    "    };",
    "    addPart(oldLines.slice(0, prefix), false, false);",
    "    addPart(oldLines.slice(prefix, oldLines.length - suffix), false, true);",
    "    addPart(newLines.slice(prefix, newLines.length - suffix), true, false);",
    "    addPart(oldLines.slice(oldLines.length - suffix), false, false);",
    "    return parts;",
    "}",
    "function freePiCountNewlines(content) {",
    "    let count = 0;",
    "    let at = -1;",
    '    while ((at = content.indexOf("\\n", at + 1)) !== -1)',
    "        count++;",
    "    return count;",
    "}",
    "function freePiCountNewlinesBefore(content, position) {",
    "    let count = 0;",
    "    let at = -1;",
    '    while ((at = content.indexOf("\\n", at + 1)) !== -1 && at < position)',
    "        count++;",
    "    return count;",
    "}",
    "function freePiFirstLines(text, limit) {",
    "    const out = [];",
    "    let at = 0;",
    "    while (out.length < limit && at < text.length) {",
    '        const nl = text.indexOf("\\n", at);',
    "        if (nl === -1) {",
    "            out.push(text.slice(at));",
    "            break;",
    "        }",
    "        out.push(text.slice(at, nl));",
    "        at = nl + 1;",
    "    }",
    "    return out;",
    "}",
    "function freePiLastLines(text, limit) {",
    "    const out = [];",
    "    if (text.length === 0)",
    "        return out;",
    '    let end = text.endsWith("\\n") ? text.length - 1 : text.length;',
    "    while (out.length < limit && end >= 0) {",
    '        const start = end === 0 ? -1 : text.lastIndexOf("\\n", end - 1);',
    "        out.push(text.slice(start + 1, end));",
    "        if (start === -1)",
    "            break;",
    "        end = start;",
    "    }",
    "    return out.reverse();",
    "}",
    "function freePiBuildDiff(oldContent, newContent, contextLines, oldLineBase, newLineBase, lineNumWidth) {",
    "    const oldL = freePiSplitLines(oldContent);",
    "    const newL = freePiSplitLines(newContent);",
    "    let prefix = 0;",
    "    const maxPrefix = Math.min(oldL.length, newL.length);",
    "    while (prefix < maxPrefix && oldL[prefix] === newL[prefix])",
    "        prefix++;",
    "    let suffix = 0;",
    "    const maxSuffix = Math.min(oldL.length - prefix, newL.length - prefix);",
    "    while (suffix < maxSuffix && oldL[oldL.length - 1 - suffix] === newL[newL.length - 1 - suffix])",
    "        suffix++;",
    '    const oldMid = oldL.slice(prefix, oldL.length - suffix).join("");',
    '    const newMid = newL.slice(prefix, newL.length - suffix).join("");',
    "    let midParts = [];",
    "    if (oldMid !== newMid || oldL.length - suffix - prefix > 0 || newL.length - suffix - prefix > 0) {",
    "        const changed = oldL.length - suffix - prefix + (newL.length - suffix - prefix);",
    '        const newlineMismatch = oldContent.endsWith("\\n") !== newContent.endsWith("\\n");',
    "        midParts = changed > freePiMaxDiffEditLength && !newlineMismatch",
    "            ? freePiBlockParts(oldMid, newMid)",
    "            : Diff.diffLines(oldMid, newMid, { maxEditLength: freePiMaxDiffEditLength }) ?? freePiBlockParts(oldMid, newMid);",
    "    }",
    "    const parts = [];",
    "    if (prefix > 0)",
    '        parts.push({ count: prefix, added: false, removed: false, value: oldL.slice(0, prefix).join("") });',
    "    for (const part of midParts)",
    "        parts.push(part);",
    "    if (suffix > 0)",
    '        parts.push({ count: suffix, added: false, removed: false, value: oldL.slice(oldL.length - suffix).join("") });',
    "    const output = [];",
    "    let oldLineNum = oldLineBase;",
    "    let newLineNum = newLineBase;",
    "    let lastWasChange = false;",
    "    let firstChangedLine;",
    "    for (let i = 0; i < parts.length; i++) {",
    "        const part = parts[i];",
    "        if (part.added || part.removed) {",
    "            if (firstChangedLine === undefined)",
    "                firstChangedLine = newLineNum;",
    '            const raw = part.value.split("\\n");',
    '            if (raw[raw.length - 1] === "")',
    "                raw.pop();",
    "            for (const line of raw) {",
    "                if (part.added) {",
    '                    output.push(`+${String(newLineNum).padStart(lineNumWidth, " ")} ${line}`);',
    "                    newLineNum++;",
    "                } else {",
    '                    output.push(`-${String(oldLineNum).padStart(lineNumWidth, " ")} ${line}`);',
    "                    oldLineNum++;",
    "                }",
    "            }",
    "            lastWasChange = true;",
    "            continue;",
    "        }",
    '        const lineCount = part.count ?? (freePiCountNewlines(part.value) + (part.value.endsWith("\\n") || part.value.length === 0 ? 0 : 1));',
    "        const nextPartIsChange = i < parts.length - 1 && (parts[i + 1].added || parts[i + 1].removed);",
    "        const hasLeadingChange = lastWasChange;",
    "        const hasTrailingChange = nextPartIsChange;",
    "        const pushContext = (line) => {",
    '            output.push(` ${String(oldLineNum).padStart(lineNumWidth, " ")} ${line}`);',
    "            oldLineNum++;",
    "            newLineNum++;",
    "        };",
    "        const pushSkipped = (count) => {",
    "            if (count <= 0)",
    "                return;",
    '            output.push(` ${"".padStart(lineNumWidth, " ")} ...`);',
    "            oldLineNum += count;",
    "            newLineNum += count;",
    "        };",
    "        if (hasLeadingChange && hasTrailingChange) {",
    "            if (lineCount <= contextLines * 2) {",
    "                for (const line of freePiFirstLines(part.value, lineCount))",
    "                    pushContext(line);",
    "            } else {",
    "                const leading = freePiFirstLines(part.value, contextLines);",
    "                const trailing = freePiLastLines(part.value, contextLines);",
    "                for (const line of leading)",
    "                    pushContext(line);",
    "                pushSkipped(lineCount - leading.length - trailing.length);",
    "                for (const line of trailing)",
    "                    pushContext(line);",
    "            }",
    "        } else if (hasLeadingChange) {",
    "            const shown = Math.min(contextLines, lineCount);",
    "            for (const line of freePiFirstLines(part.value, shown))",
    "                pushContext(line);",
    "            pushSkipped(lineCount - shown);",
    "        } else if (hasTrailingChange) {",
    "            const shown = Math.min(contextLines, lineCount);",
    "            const skipped = lineCount - shown;",
    "            pushSkipped(skipped);",
    "            for (const line of freePiLastLines(part.value, shown))",
    "                pushContext(line);",
    "        } else {",
    "            oldLineNum += lineCount;",
    "            newLineNum += lineCount;",
    "        }",
    "        lastWasChange = false;",
    "    }",
    '    return { diff: output.join("\\n"), firstChangedLine };',
    "}",
    "export function generateDiffString(oldContent, newContent, contextLines = 4, hint) {",
    "    const lineNumWidth = String(Math.max(freePiCountNewlines(oldContent), freePiCountNewlines(newContent)) + 1).length;",
    "    if (hint && hint.oldStart >= 0 && hint.oldEnd >= hint.oldStart && hint.oldEnd <= oldContent.length && hint.newEnd <= newContent.length) {",
    "        const findLineStart = (text, position, back) => {",
    "            let p = position;",
    "            for (let i = 0; i <= back; i++) {",
    "                if (p <= 0)",
    "                    return 0;",
    '                const prev = text.lastIndexOf("\\n", p - 1);',
    "                if (prev === -1)",
    "                    return 0;",
    "                p = prev;",
    "            }",
    "            return p === 0 ? 0 : p + 1;",
    "        };",
    "        const winStart = findLineStart(oldContent, hint.oldStart, contextLines);",
    "        let winEndOld = hint.oldEnd;",
    '        if (winEndOld > 0 && oldContent[winEndOld - 1] !== "\\n") {',
    '            const nl = oldContent.indexOf("\\n", winEndOld);',
    "            winEndOld = nl === -1 ? oldContent.length : nl + 1;",
    "        }",
    "        for (let i = 0; i < contextLines && winEndOld < oldContent.length; i++) {",
    '            const nl = oldContent.indexOf("\\n", winEndOld);',
    "            winEndOld = nl === -1 ? oldContent.length : nl + 1;",
    "        }",
    "        const winEndNew = hint.newEnd + (winEndOld - hint.oldEnd);",
    "        const lineBase = freePiCountNewlinesBefore(oldContent, winStart) + 1;",
    "        const core = freePiBuildDiff(oldContent.slice(winStart, winEndOld), newContent.slice(winStart, winEndNew), contextLines, lineBase, lineBase, lineNumWidth);",
    '        const lines = core.diff.length > 0 ? core.diff.split("\\n") : [];',
    '        const prefix = winStart > 0 ? [` ${"".padStart(lineNumWidth, " ")} ...`] : [];',
    '        const suffix = winEndOld < oldContent.length ? [` ${"".padStart(lineNumWidth, " ")} ...`] : [];',
    '        return { diff: [...prefix, ...lines, ...suffix].join("\\n"), firstChangedLine: core.firstChangedLine };',
    "    }",
    "    return freePiBuildDiff(oldContent, newContent, contextLines, 1, 1, lineNumWidth);",
    "}",
  ].join("\n");
  after = `${after.slice(0, genStart) + genReplacement}\n${after.slice(genEnd)}`;

  const computeTarget = [
    "        const { baseContent, newContent } = applyEditsToNormalizedContent(normalizedContent, edits, path);",
    "        // Generate the diff",
    "        return generateDiffString(baseContent, newContent);",
  ].join("\n");
  if (!after.includes(computeTarget)) throw new Error("edit-diff.js computeEditsDiff target not found");
  after = after.replace(
    computeTarget,
    [
      "        const { baseContent, newContent, hint } = applyEditsToNormalizedContent(normalizedContent, edits, path);",
      "        // Generate the diff",
      "        return generateDiffString(baseContent, newContent, 4, hint);",
    ].join("\n"),
  );

  writeIfChanged(editDiffPath, before, after);
}

function patchRunnerContextReadOnly(piDist: string): void {
  const runnerPath = requireFile(join(piDist, "core", "extensions", "runner.js"), "runner.js");
  const before = read(runnerPath);
  if (before.includes("freePiReadOnlyContext")) return;
  const target = [
    "    async emitContext(messages) {",
    "        const ctx = this.createContext();",
    "        let currentMessages = structuredClone(messages);",
  ].join("\n");
  if (!before.includes(target)) throw new Error("runner.js emitContext target not found");
  const replacement = [
    "    async emitContext(messages) {",
    "        const ctx = this.createContext();",
    "        // freePiReadOnlyContext: skip structuredClone when every context handler is marked read-only.",
    "        let freePiCloneNeeded = false;",
    '        for (const { handlers } of snapshotEventHandlers(this.extensions, "context")) {',
    "            for (const handler of handlers) {",
    "                if (!handler || handler.freePiReadOnlyContext !== true) {",
    "                    freePiCloneNeeded = true;",
    "                    break;",
    "                }",
    "            }",
    "            if (freePiCloneNeeded)",
    "                break;",
    "        }",
    "        if (!freePiCloneNeeded) {",
    '            for (const { handlers } of snapshotEventHandlers(this.extensions, "context_with_system")) {',
    "                for (const handler of handlers) {",
    "                    if (!handler || handler.freePiReadOnlyContext !== true) {",
    "                        freePiCloneNeeded = true;",
    "                        break;",
    "                    }",
    "                }",
    "                if (freePiCloneNeeded)",
    "                    break;",
    "            }",
    "        }",
    "        let currentMessages = freePiCloneNeeded ? structuredClone(messages) : messages;",
  ].join("\n");
  writeIfChanged(runnerPath, before, before.replace(target, replacement));
}

export function patchStreamingRead(piDist: string): void {
  const path = requireFile(join(piDist, "core", "tools", "read.js"), "read.js");
  const before = read(path);
  let after = before;
  const fsImportTarget = 'import { constants } from "fs";';
  const fsImportPatched = 'import { closeSync, constants, openSync, readSync, statSync } from "fs";';
  if (after.includes(fsImportTarget)) {
    after = after.replace(fsImportTarget, fsImportPatched);
  } else if (!after.includes(fsImportPatched)) {
    throw new Error("read.js fs import target not found");
  }

  // Replace the whole text-read + notice block so both fresh SDK files and the older
  // freePiStreamRead patch upgrade cleanly.
  const blockStart = "                            // Read text content.";
  const blockEnd = '                            content = [{ type: "text", text: outputText }];';
  const startIdx = after.indexOf(blockStart);
  const endIdx = after.indexOf(blockEnd, startIdx + blockStart.length);
  if (startIdx === -1 || endIdx === -1) throw new Error("read.js text read block target not found");
  const readReplacement = [
    "                            // Read text content.",
    "                            // freePiStreamRead: stream large local files and stop once the requested window/byte cap is full.",
    "                            let allLines;",
    "                            let freePiStat;",
    "                            let freePiTotalLines = null;",
    "                            let freePiHasMore = false;",
    "                            let freePiFirstLineBytes = null;",
    "                            if (ops === defaultReadOperations) {",
    "                                try {",
    "                                    freePiStat = statSync(absolutePath);",
    "                                }",
    "                                catch {",
    "                                    freePiStat = undefined;",
    "                                }",
    "                            }",
    "                            if (freePiStat && freePiStat.size > 8 * 1024 * 1024 && ops === defaultReadOperations) {",
    "                                const freePiStart = offset ? Math.max(0, offset - 1) : 0;",
    "                                const freePiCappedByDefault = limit === undefined || limit > DEFAULT_MAX_LINES;",
    "                                const freePiCap = Math.max(1, Math.min(limit !== undefined ? limit : DEFAULT_MAX_LINES, DEFAULT_MAX_LINES));",
    "                                const freePiReadCap = freePiCappedByDefault ? DEFAULT_MAX_LINES + 1 : freePiCap;",
    "                                const freePiWindow = freePiReadWindow(absolutePath, freePiStart, freePiReadCap);",
    "                                allLines = freePiWindow.lines;",
    "                                freePiTotalLines = freePiWindow.totalLines;",
    "                                freePiHasMore = freePiWindow.hasMore;",
    "                                freePiFirstLineBytes = freePiWindow.firstLineBytes;",
    "                            }",
    "                            else {",
    "                                const buffer = await ops.readFile(absolutePath);",
    '                                const textContent = buffer.toString("utf-8");',
    '                                allLines = textContent.split("\\n");',
    "                                freePiTotalLines = allLines.length;",
    "                            }",
    "                            const totalFileLines = freePiTotalLines !== null ? freePiTotalLines : allLines.length;",
    "                            // Apply offset if specified. Convert from 1-indexed input to 0-indexed array access.",
    "                            const startLine = offset ? Math.max(0, offset - 1) : 0;",
    "                            const startLineDisplay = startLine + 1;",
    "                            // Check if offset is out of bounds.",
    "                            if (!freePiHasMore && startLine >= allLines.length) {",
    "                                throw new Error(`Offset ${offset} is beyond end of file (${totalFileLines} lines total)`);",
    "                            }",
    "                            let selectedContent;",
    "                            let userLimitedLines;",
    "                            // If limit is specified by the user, honor it first. Otherwise truncateHead decides.",
    "                            if (limit !== undefined) {",
    "                                const endLine = Math.min(startLine + limit, allLines.length);",
    '                                selectedContent = allLines.slice(startLine, endLine).join("\\n");',
    "                                userLimitedLines = endLine - startLine;",
    "                            }",
    "                            else {",
    '                                selectedContent = allLines.slice(startLine).join("\\n");',
    "                            }",
    "                            // Apply truncation, respecting both line and byte limits.",
    "                            const truncation = truncateHead(selectedContent);",
    "                            let outputText;",
    "                            if (truncation.firstLineExceedsLimit) {",
    "                                // First line alone exceeds the byte limit. Point the model at a bash fallback.",
    "                                const firstLineSize = formatSize(freePiFirstLineBytes !== null ? freePiFirstLineBytes : Buffer.byteLength(allLines[startLine], 'utf-8'));",
    "                                outputText = `[Line ${startLineDisplay} is ${firstLineSize}, exceeds ${formatSize(DEFAULT_MAX_BYTES)} limit. Use bash: sed -n '${startLineDisplay}p' ${path} | head -c ${DEFAULT_MAX_BYTES}]`;",
    "                                details = { truncation };",
    "                            }",
    "                            else if (truncation.truncated) {",
    "                                // Truncation occurred. Build an actionable continuation notice.",
    "                                const endLineDisplay = startLineDisplay + truncation.outputLines - 1;",
    "                                const nextOffset = endLineDisplay + 1;",
    "                                outputText = truncation.content;",
    '                                const freePiTotalNote = freePiTotalLines !== null ? ` of ${totalFileLines}` : "";',
    '                                if (truncation.truncatedBy === "lines") {',
    "                                    outputText += `\\n\\n[Showing lines ${startLineDisplay}-${endLineDisplay}${freePiTotalNote}. Use offset=${nextOffset} to continue.]`;",
    "                                }",
    "                                else {",
    "                                    outputText += `\\n\\n[Showing lines ${startLineDisplay}-${endLineDisplay}${freePiTotalNote} (${formatSize(DEFAULT_MAX_BYTES)} limit). Use offset=${nextOffset} to continue.]`;",
    "                                }",
    "                                details = { truncation };",
    "                            }",
    "                            else if (userLimitedLines !== undefined && (startLine + userLimitedLines < allLines.length || freePiHasMore)) {",
    "                                // User-specified limit stopped early, but the file still has more content.",
    "                                const nextOffset = startLine + userLimitedLines + 1;",
    "                                if (freePiTotalLines !== null) {",
    "                                    const remaining = totalFileLines - (startLine + userLimitedLines);",
    "                                    outputText = `${truncation.content}\\n\\n[${remaining} more lines in file. Use offset=${nextOffset} to continue.]`;",
    "                                }",
    "                                else {",
    "                                    outputText = `${truncation.content}\\n\\n[More lines in file. Use offset=${nextOffset} to continue.]`;",
    "                                }",
    "                            }",
    "                            else if (freePiHasMore) {",
    '                                const shownLines = selectedContent.length === 0 ? 0 : selectedContent.split("\\n").length;',
    "                                const endLineDisplay = startLineDisplay + Math.max(0, shownLines - 1);",
    "                                const nextOffset = endLineDisplay + 1;",
    "                                outputText = `${truncation.content}\\n\\n[Showing lines ${startLineDisplay}-${endLineDisplay}. Use offset=${nextOffset} to continue.]`;",
    "                            }",
    "                            else {",
    "                                // No truncation and no remaining user-limited content.",
    "                                outputText = truncation.content;",
    "                            }",
  ].join("\n");
  after = `${after.slice(0, startIdx) + readReplacement}\n${after.slice(endIdx)}`;

  const opsMarker = "const defaultReadOperations = {";
  const opsIdx = after.indexOf(opsMarker);
  if (opsIdx === -1) throw new Error("read.js defaultReadOperations target not found");
  const helper = `// freePiStreamRead: streaming line-window reader matching text.split("\\n") indices; stops once the window/byte cap is full.
const freePiCheckpointStride = 4096;
const freePiCheckpointCache = new Map();
function freePiCheckpointsFor(filePath, stat) {
    let entry = freePiCheckpointCache.get(filePath);
    if (!entry || entry.mtimeMs !== stat.mtimeMs || entry.ctimeMs !== stat.ctimeMs || entry.size !== stat.size || entry.ino !== stat.ino) {
        entry = { mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, size: stat.size, ino: stat.ino, offsets: [], complete: false, totalLines: null };
        freePiCheckpointCache.set(filePath, entry);
        if (freePiCheckpointCache.size > 8) {
            const oldest = freePiCheckpointCache.keys().next().value;
            freePiCheckpointCache.delete(oldest);
        }
    }
    return entry;
}
function freePiReadWindow(filePath, startLine, maxLines) {
    let cache = null;
    try {
        cache = freePiCheckpointsFor(filePath, statSync(filePath));
    }
    catch {
        cache = null;
    }
    if (cache && cache.complete && startLine >= cache.totalLines) {
        const empty = [];
        empty.length = 0;
        return { lines: empty, totalLines: cache.totalLines, hasMore: false, firstLineBytes: null };
    }
    const fd = openSync(filePath, "r");
    const lines = [];
    let totalLines = 0;
    let collected = 0;
    let collectedBytes = 0;
    let firstLineBytes = null;
    const cap = Math.max(1, maxLines);
    const maxStoredLineBytes = DEFAULT_MAX_BYTES + 64;
    let stopped = false;
    const chunkSize = 1 << 20;
    const buffer = Buffer.allocUnsafe(chunkSize);
    let parts = [];
    let storedBytes = 0;
    let lineBytes = 0;
    let overflowed = false;
    const resetLine = () => {
        parts = [];
        storedBytes = 0;
        lineBytes = 0;
        overflowed = false;
    };
    const appendSegment = (view, start, end) => {
        if (totalLines < startLine || collected >= cap) return;
        const len = end - start;
        if (len <= 0) return;
        lineBytes += len;
        if (overflowed) return;
        const room = maxStoredLineBytes - storedBytes;
        if (len <= room) {
            parts.push(Buffer.from(view.subarray(start, end)));
            storedBytes += len;
        }
        else {
            if (room > 0) {
                parts.push(Buffer.from(view.subarray(start, start + room)));
                storedBytes += room;
            }
            overflowed = true;
        }
    };
    const emitLine = () => {
        if (totalLines >= startLine && collected < cap) {
            let line;
            if (lineBytes === 0) line = "";
            else if (parts.length === 1) line = parts[0].toString("utf-8");
            else line = Buffer.concat(parts, storedBytes).toString("utf-8");
            lines[totalLines] = line;
            if (totalLines === startLine) firstLineBytes = lineBytes;
            collected++;
            collectedBytes += lineBytes;
        }
        totalLines++;
        resetLine();
    };
    try {
        let position = 0;
        let lineStartByte = 0;
        if (cache) {
            const target = Math.floor(startLine / freePiCheckpointStride);
            let checkpoint = Math.min(target, cache.offsets.length - 1);
            while (checkpoint >= 0 && cache.offsets[checkpoint] === undefined) checkpoint--;
            if (checkpoint >= 0) {
                totalLines = checkpoint * freePiCheckpointStride;
                position = cache.offsets[checkpoint];
                lineStartByte = position;
            }
        }
        while (!stopped) {
            const chunkStart = position;
            const bytesRead = readSync(fd, buffer, 0, chunkSize, position);
            if (bytesRead === 0) break;
            position += bytesRead;
            const view = buffer.subarray(0, bytesRead);
            let start = 0;
            for (;;) {
                const nl = view.indexOf(10, start);
                if (nl === -1) {
                    appendSegment(view, start, bytesRead);
                    break;
                }
                if (cache && totalLines % freePiCheckpointStride === 0) {
                    const slot = totalLines / freePiCheckpointStride;
                    if (cache.offsets[slot] === undefined) cache.offsets[slot] = lineStartByte;
                }
                appendSegment(view, start, nl);
                emitLine();
                lineStartByte = chunkStart + nl + 1;
                start = nl + 1;
                if (collected >= cap || (collected > 0 && collectedBytes > DEFAULT_MAX_BYTES)) {
                    stopped = true;
                    break;
                }
            }
        }
        if (!stopped) {
            if (cache && totalLines % freePiCheckpointStride === 0) {
                const slot = totalLines / freePiCheckpointStride;
                if (cache.offsets[slot] === undefined) cache.offsets[slot] = lineStartByte;
            }
            emitLine();
        }
    }
    finally {
        closeSync(fd);
    }
    if (stopped) {
        lines.length = startLine + collected;
        return { lines, totalLines: null, hasMore: true, firstLineBytes };
    }
    if (cache) {
        cache.complete = true;
        cache.totalLines = totalLines;
    }
    lines.length = totalLines;
    return { lines, totalLines, hasMore: false, firstLineBytes };
}`;
  const helperStart = after.indexOf("// freePiStreamRead:");
  if (helperStart !== -1 && helperStart < opsIdx) {
    after = `${after.slice(0, helperStart) + helper}\n\n${after.slice(opsIdx)}`;
  } else {
    after = `${after.slice(0, opsIdx) + helper}\n\n${after.slice(opsIdx)}`;
  }
  writeIfChanged(path, before, after);
}

/** ls.js: use readdir(withFileTypes) so listing a directory needs no per-entry stat. */
export function patchLsDirents(piDist: string): void {
  const path = requireFile(join(piDist, "core", "tools", "ls.js"), "ls.js");
  const before = read(path);
  if (before.includes("freePiLsDirents")) return;
  const startMarker = "                        // Read directory entries.";
  const endMarker = '                        signal?.removeEventListener("abort", onAbort);';
  const startIdx = before.indexOf(startMarker);
  const endIdx = before.indexOf(endMarker, startIdx + startMarker.length);
  if (startIdx === -1 || endIdx === -1) throw new Error("ls.js readdir block target not found");
  const replacement = [
    "                        // Read directory entries.",
    "                        // freePiLsDirents: local dirs use readdir withFileTypes to skip one stat per entry.",
    "                        const useDirents = ops === defaultLsOperations;",
    "                        let entries;",
    "                        try {",
    "                            entries = useDirents ? await fsReaddir(dirPath, { withFileTypes: true }) : await ops.readdir(dirPath);",
    "                        }",
    "                        catch (e) {",
    "                            reject(new Error(`Cannot read directory: ${e.message}`));",
    "                            return;",
    "                        }",
    "                        // Sort alphabetically, case-insensitive.",
    '                        const freePiEntryName = (entry) => (typeof entry === "string" ? entry : entry.name);',
    "                        entries.sort((a, b) => freePiEntryName(a).toLowerCase().localeCompare(freePiEntryName(b).toLowerCase()));",
    "                        // Format entries with directory indicators.",
    "                        const results = [];",
    "                        let entryLimitReached = false;",
    "                        for (const entry of entries) {",
    "                            if (results.length >= effectiveLimit) {",
    "                                entryLimitReached = true;",
    "                                break;",
    "                            }",
    "                            if (useDirents) {",
    '                                let suffix = "";',
    "                                if (entry.isDirectory()) {",
    '                                    suffix = "/";',
    "                                }",
    "                                else if (entry.isSymbolicLink()) {",
    "                                    try {",
    "                                        const entryStat = await ops.stat(nodePath.join(dirPath, entry.name));",
    "                                        if (entryStat.isDirectory())",
    '                                            suffix = "/";',
    "                                    }",
    "                                    catch {",
    "                                        // Skip entries we cannot stat.",
    "                                        continue;",
    "                                    }",
    "                                }",
    "                                results.push(entry.name + suffix);",
    "                                continue;",
    "                            }",
    "                            const fullPath = nodePath.join(dirPath, entry);",
    '                            let suffix = "";',
    "                            try {",
    "                                const entryStat = await ops.stat(fullPath);",
    "                                if (entryStat.isDirectory())",
    '                                    suffix = "/";',
    "                            }",
    "                            catch {",
    "                                // Skip entries we cannot stat.",
    "                                continue;",
    "                            }",
    "                            results.push(entry + suffix);",
    "                        }",
    "",
  ].join("\n");
  const after = before.slice(0, startIdx) + replacement + before.slice(endIdx);
  writeIfChanged(path, before, after);
}

function patchTruncateDefaults(piDist: string): void {
  const truncatePath = requireFile(join(piDist, "core", "tools", "truncate.js"), "truncate.js");
  const before = read(truncatePath);
  let after = before;
  if (!after.includes("freePiDefaultMaxBytes")) {
    const needle = "export const DEFAULT_MAX_BYTES = 50 * 1024; // 50KB";
    if (!after.includes(needle)) throw new Error("truncate.js DEFAULT_MAX_BYTES target not found");
    after = after.replace(
      needle,
      "export const DEFAULT_MAX_BYTES = 24 * 1024; // freePiDefaultMaxBytes: 24KB default tool output cap",
    );
    if (!after.includes("freePiDefaultMaxBytes")) throw new Error("truncate.js DEFAULT_MAX_BYTES patch failed");
    writeIfChanged(truncatePath, before, after);
  }
}

function patchLazyProviderCatalogs(modules: string): void {
  const piAiDist = join(modules, "@earendil-works", "pi-ai", "dist");
  const providersDir = join(piAiDist, "providers");
  if (!existsSync(providersDir)) throw new Error(`providers directory not found: ${providersDir}`);

  const helperPath = join(providersDir, "free-pi-models.js");
  const helperSource = [
    "// freePiLazyModels: keep provider catalogs lazy until getModels()/getAllModels() is read.",
    "export function freePiLazyModels(...args) {",
    "    let mapper;",
    '    if (typeof args[args.length - 1] === "function")',
    "        mapper = args.pop();",
    "    let resolved;",
    "    return {",
    "        freePiResolve() {",
    "            if (resolved === undefined) {",
    "                const models = [];",
    "                for (const map of args)",
    "                    models.push(...Object.values(map));",
    "                resolved = mapper ? models.map(mapper) : models;",
    "            }",
    "            return resolved;",
    "        },",
    "    };",
    "}",
    "",
  ].join("\n");
  writeIfChanged(helperPath, existsSync(helperPath) ? read(helperPath) : "", helperSource);

  // Every built-in provider passes lazy model maps to createProvider; Object.values on each
  // catalog happens only when the provider's models are actually read.
  for (const name of readdirSync(providersDir)) {
    if (!name.endsWith(".js") || name.endsWith(".models.js") || name === "free-pi-models.js") continue;
    const filePath = join(providersDir, name);
    const before = read(filePath);
    const isBaselineTarget =
      name !== "all.js" && Boolean(baseline.pristineFiles[`@earendil-works/pi-ai/dist/providers/${name}`]);
    if (before.includes("free-pi-models.js")) {
      if (isBaselineTarget && !before.includes("freePiLazyModels"))
        throw new Error(`${name}: model catalog lazy patch marker missing`);
      continue;
    }
    if (!isBaselineTarget) continue;
    const matchedCatalog =
      before.includes("...Object.values(") ||
      before.includes("Object.values(RADIUS_MODELS)") ||
      /Object\.values\([A-Z0-9_]+_MODELS\)/.test(before);
    if (!matchedCatalog) throw new Error(`${name}: model catalog Object.values target not found`);
    let after = before;
    after = after.replace(/models:\s*\[((?:\s*\.\.\.Object\.values\([^)]+\),?\s*)+)\]/g, (_match, inner: string) => {
      const names = [...inner.matchAll(/\.\.\.Object\.values\(([^)]+)\)/g)].map((m) => m[1]);
      return `models: freePiLazyModels(${names.join(", ")})`;
    });
    after = after.replace(
      /Object\.values\(RADIUS_MODELS\)\.map\(\(model\) => \(\{ \.\.\.model, provider: id \}\)\)/g,
      "freePiLazyModels(RADIUS_MODELS, (model) => ({ ...model, provider: id }))",
    );
    after = after.replace(/Object\.values\(([A-Z0-9_]+_MODELS)\)/g, "freePiLazyModels($1)");
    if (/Object\.values\([A-Z0-9_]+_MODELS\)/.test(after)) {
      throw new Error(`${name}: unconverted model catalog expression`);
    }
    if (!after.includes("freePiLazyModels")) throw new Error(`${name}: model catalog lazy rewrite failed`);
    if (name === "radius.js") {
      const radiusGetModels = "getModels: () => dynamicModels ?? baselineModels,";
      if (!after.includes(radiusGetModels)) throw new Error("radius.js getModels target not found");
      after = after.replace(
        radiusGetModels,
        "getModels: () => dynamicModels ?? baselineModels?.freePiResolve?.() ?? baselineModels,",
      );
    }
    after = `import { freePiLazyModels } from "./free-pi-models.js";\n${after}`;
    writeIfChanged(filePath, before, after);
  }

  // createProvider resolves lazy model maps only when currentModels() is called.
  const modelsPath = requireFile(join(piAiDist, "models.js"), "models.js");
  {
    const before = read(modelsPath);
    let after = before;
    if (!after.includes("freePiResolveModels")) {
      const createProviderNeedle = "export function createProvider(input) {";
      const mergedNeedle = "        const merged = [...baselineModels];";
      if (!after.includes(createProviderNeedle)) throw new Error("models.js createProvider target not found");
      if (!after.includes(mergedNeedle)) throw new Error("models.js merged baselineModels target not found");
      after = after.replace(
        createProviderNeedle,
        [
          "function freePiResolveModels(models) {",
          '    return typeof models?.freePiResolve === "function" ? models.freePiResolve() : models;',
          "}",
          createProviderNeedle,
        ].join("\n"),
      );
      after = after.replace(mergedNeedle, "        const merged = [...freePiResolveModels(baselineModels)];");
      after = after.replace(
        /    return provider;\n}\n(\/\*\*\n \* Runtime-checked narrowing)/,
        [
          '    if (typeof baselineModels?.freePiResolve === "function") {',
          "        provider.__freePiLazy = true;",
          "    }",
          "    return provider;",
          "}",
          "$1",
        ].join("\n"),
      );
      if (
        !after.includes("function freePiResolveModels(models)") ||
        !after.includes("freePiResolveModels(baselineModels)") ||
        !after.includes("provider.__freePiLazy = true")
      ) {
        throw new Error("models.js createProvider patch failed");
      }
      writeIfChanged(modelsPath, before, after);
    }
  }

  // Each provider's model catalog file no longer statically imports its JSON data. Data is read
  // from PI_PACKAGE_DIR/providers-data (compiled/runtime layouts) or the package's data/ directory
  // (source/node_modules) on first catalog access, then flattened through a lazy Proxy.
  for (const name of readdirSync(providersDir)) {
    if (!name.endsWith(".models.js")) continue;
    const filePath = join(providersDir, name);
    const before = read(filePath);
    if (before.includes("freePiLazyCatalog")) continue;
    const jsonImport = /import values from "\.\/data\/([^"]+\.json)" with \{ type: "json" \};\n/;
    const match = jsonImport.exec(before);
    if (!match) throw new Error(`${name}: JSON model data import target not found`);
    const dataFile = match[1]!;
    let after = before.replace(
      jsonImport,
      [
        'import { readFileSync } from "node:fs";',
        'import { join } from "node:path";',
        'import { fileURLToPath } from "node:url";',
        "",
      ].join("\n"),
    );
    const catalogImport = /(import \{ flatten[^\n]+\n)/;
    if (!catalogImport.test(after)) throw new Error(`${name}: model-catalog import target not found`);
    const helper = [
      "",
      "let freePiValues;",
      "function freePiLoadValues() {",
      "    if (freePiValues !== undefined)",
      "        return freePiValues;",
      `    const fileName = ${JSON.stringify(dataFile)};`,
      "    const candidates = [];",
      "    if (process.env.PI_PACKAGE_DIR)",
      '        candidates.push(join(process.env.PI_PACKAGE_DIR, "providers-data", fileName));',
      '    candidates.push(fileURLToPath(new URL("./data/" + fileName, import.meta.url)));',
      "    let lastError;",
      "    for (const candidate of candidates) {",
      "        try {",
      '            freePiValues = JSON.parse(readFileSync(candidate, "utf8"));',
      "            return freePiValues;",
      "        }",
      "        catch (error) {",
      "            lastError = error;",
      "        }",
      "    }",
      '    throw lastError ?? new Error("freePiLazyCatalog: cannot load " + fileName);',
      "}",
      "function freePiLazyCatalog(load) {",
      "    let target;",
      "    const ensure = () => target ?? (target = load());",
      "    return new Proxy({}, {",
      "        get(_target, prop) {",
      "            return Reflect.get(ensure(), prop);",
      "        },",
      "        has(_target, prop) {",
      "            return Reflect.has(ensure(), prop);",
      "        },",
      "        ownKeys() {",
      "            return Reflect.ownKeys(ensure());",
      "        },",
      "        getOwnPropertyDescriptor(_target, prop) {",
      "            return Reflect.getOwnPropertyDescriptor(ensure(), prop);",
      "        },",
      "        getPrototypeOf() {",
      "            return Reflect.getPrototypeOf(ensure());",
      "        },",
      "    });",
      "}",
      "",
    ].join("\n");
    after = after.replace(catalogImport, `$1${helper}`);
    after = after.replace(
      /export const (\w+) = (flatten\w+)\(("[^"]+"), values\);/g,
      "export const $1 = freePiLazyCatalog(() => $2($3, freePiLoadValues()));",
    );
    if (
      !after.includes("freePiLazyCatalog") ||
      !/export const \w+ = freePiLazyCatalog\(\(\) => flatten\w+\(/.test(after)
    )
      throw new Error(`${name}: lazy catalog rewrite failed`);
    writeIfChanged(filePath, before, after);
  }

  // image-models.js used to iterate every provider catalog at module load. Build its map lazily.
  const imageModelsPath = requireFile(join(piAiDist, "image-models.js"), "image-models.js");
  {
    const before = read(imageModelsPath);
    let after = before;
    if (!after.includes("freePiEnsureImageModels")) {
      const block = [
        "const imageModelsByProvider = new Map();",
        "for (const [provider, models] of Object.entries(IMAGE_MODELS)) {",
        "    const imageModels = new Map();",
        "    for (const model of Object.values(models)) {",
        "        imageModels.set(model.id, model);",
        "    }",
        "    if (imageModels.size > 0)",
        "        imageModelsByProvider.set(provider, imageModels);",
        "}",
      ].join("\n");
      if (!after.includes(block)) throw new Error("image-models.js init target not found");
      after = after.replace(
        block,
        [
          "let imageModelsByProvider;",
          "function freePiEnsureImageModels() {",
          "    if (imageModelsByProvider)",
          "        return imageModelsByProvider;",
          "    imageModelsByProvider = new Map();",
          "    for (const [provider, models] of Object.entries(IMAGE_MODELS)) {",
          "        const imageModels = new Map();",
          "        for (const model of Object.values(models)) {",
          "            imageModels.set(model.id, model);",
          "        }",
          "        if (imageModels.size > 0)",
          "            imageModelsByProvider.set(provider, imageModels);",
          "    }",
          "    return imageModelsByProvider;",
          "}",
        ].join("\n"),
      );
      after = after
        .replace(
          "return imageModelsByProvider.get(provider)?.get(modelId);",
          "return freePiEnsureImageModels().get(provider)?.get(modelId);",
        )
        .replace(
          "return Array.from(imageModelsByProvider.keys());",
          "return Array.from(freePiEnsureImageModels().keys());",
        )
        .replace(
          "const models = imageModelsByProvider.get(provider);",
          "const models = freePiEnsureImageModels().get(provider);",
        );
      if (
        (after.match(/freePiEnsureImageModels/g) ?? []).length < 4 ||
        after.includes("imageModelsByProvider.get(") ||
        after.includes("Array.from(imageModelsByProvider.keys())")
      ) {
        throw new Error("image-models.js lazy initialization patch failed");
      }
      writeIfChanged(imageModelsPath, before, after);
    }
  }

  // Mark built-in providers (including radiusProvider) lazy and make ModelRuntime snapshots skip
  // catalogs of unconfigured built-ins; /login still sees every provider's auth metadata.
  const allPath = requireFile(join(providersDir, "all.js"), "providers/all.js");
  {
    const before = read(allPath);
    let after = before;
    if (!after.includes("provider.__freePiLazy = true")) {
      const builtin = /export function builtinProviders\(\) \{\n    return \[([\s\S]*?)\n    \];\n\}/;
      if (!builtin.test(after)) throw new Error("all.js builtinProviders target not found");
      after = after.replace(
        builtin,
        [
          "export function builtinProviders() {",
          "    return [",
          "$1",
          "    ].map((provider) => {",
          "        provider.__freePiLazy = true;",
          "        return provider;",
          "    });",
          "}",
        ].join("\n"),
      );
      if (!after.includes("provider.__freePiLazy = true")) throw new Error("all.js builtinProviders patch failed");
      writeIfChanged(allPath, before, after);
    }
  }

  const modelRuntimePath = requireFile(
    join(modules, "@earendil-works", "pi-coding-agent", "dist", "core", "model-runtime.js"),
    "model-runtime.js",
  );
  {
    const before = read(modelRuntimePath);
    let after = before;
    if (!after.includes("freePiSnapshotModels")) {
      const helper = [
        "function freePiSnapshotModels(runtime, configured = runtime.snapshot.configuredProviders) {",
        "    const stored = runtime.snapshot.storedProviders;",
        "    const all = [];",
        "    for (const provider of runtime.models.getProviders()) {",
        "        if (provider.__freePiLazy && !configured.has(provider.id) && !stored.has(provider.id))",
        "            continue;",
        "        try {",
        "            all.push(...provider.getModels());",
        "        }",
        "        catch {",
        "        }",
        "    }",
        "    return all;",
        "}",
        "",
      ].join("\n");
      const marker =
        "/** Credentials changed successfully, but the local model/auth snapshot could not be synchronized. */";
      if (!after.includes(marker)) throw new Error("model-runtime.js helper target not found");
      after = after.replace(marker, `${helper}${marker}`);
      after = after.replace(
        "    updateModelSnapshot() {\n        const all = [...this.models.getModels()];",
        "    updateModelSnapshot() {\n        const all = freePiSnapshotModels(this);",
      );
      after = after.replace(
        "        this.snapshot = {\n            all: [...this.models.getModels()],\n            available: [...available],\n            configuredProviders,",
        "        this.snapshot = {\n            all: freePiSnapshotModels(this, configuredProviders),\n            available: [...available],\n            configuredProviders,",
      );
      after = after.replace(
        "            const all = [...this.models.getModels()];\n            const availableById",
        "            const all = freePiSnapshotModels(this, configuredProviders);\n            const availableById",
      );
      if ((after.match(/freePiSnapshotModels/g) ?? []).length < 4) {
        throw new Error("model-runtime.js snapshot targets not found");
      }
      writeIfChanged(modelRuntimePath, before, after);
    }
  }
}

function patchMcpHardening(piDist: string): void {
  const mcpConfigPath = requireFile(join(piDist, "extensions", "mcp", "config.js"), "mcp config.js");
  {
    const before = read(mcpConfigPath);
    let after = before;
    if (!after.includes("freePiMcpAtomic")) {
      after = after.replace(
        'import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";',
        'import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";',
      );
      const oldEdit = [
        "function editMcpServers(path, edit) {",
        '    const text = existsSync(path) ? readFileSync(path, "utf8") : undefined;',
        "    const parsed = text === undefined ? {} : JSON.parse(text);",
        "    if (!isRecord(parsed) || (parsed.mcpServers !== undefined && !isRecord(parsed.mcpServers))) {",
        '        throw new Error(`${path}: expected an object with an "mcpServers" object`);',
        "    }",
        "    const servers = isRecord(parsed.mcpServers) ? parsed.mcpServers : undefined;",
        "    if (!edit(servers, parsed))",
        "        return;",
        '    const indent = (text && /^([ \\t]+)\\S/m.exec(text)?.[1]) || "  ";',
        "    mkdirSync(dirname(path), { recursive: true });",
        "    writeFileSync(path, `${JSON.stringify(parsed, null, indent)}\\n`);",
        "}",
      ].join("\n");
      const newEdit = [
        "// freePiMcpAtomic: lock + atomic 0600 write for mcp.json (it holds headers/secrets).",
        "function editMcpServers(path, edit) {",
        "    const lockPath = `${path}.lock`;",
        "    let lockFd;",
        "    for (let attempt = 0; attempt < 100 && lockFd === undefined; attempt++) {",
        "        try {",
        "            mkdirSync(dirname(path), { recursive: true, mode: 0o700 });",
        '            lockFd = openSync(lockPath, "wx", 0o600);',
        "        }",
        "        catch (error) {",
        '            if (error?.code !== "EEXIST")',
        "                throw error;",
        "            try {",
        "                if (Date.now() - statSync(lockPath).mtimeMs > 10000)",
        "                    unlinkSync(lockPath);",
        "            }",
        "            catch { }",
        "            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);",
        "        }",
        "    }",
        "    if (lockFd === undefined)",
        "        throw new Error(`${path}: timed out waiting for the MCP config lock`);",
        "    try {",
        '        const text = existsSync(path) ? readFileSync(path, "utf8") : undefined;',
        "        let parsed;",
        "        try {",
        "            parsed = text === undefined ? {} : JSON.parse(text);",
        "        }",
        "        catch (error) {",
        "            throw new Error(`${path}: invalid JSON (${error instanceof Error ? error.message : String(error)}). Fix or remove the file, then retry.`);",
        "        }",
        "        if (!isRecord(parsed) || (parsed.mcpServers !== undefined && !isRecord(parsed.mcpServers))) {",
        '            throw new Error(`${path}: expected an object with an "mcpServers" object`);',
        "        }",
        "        const servers = isRecord(parsed.mcpServers) ? parsed.mcpServers : undefined;",
        "        if (!edit(servers, parsed))",
        "            return;",
        '        const indent = (text && /^([ \\t]+)\\S/m.exec(text)?.[1]) || "  ";',
        "        const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;",
        "        try {",
        "            writeFileSync(tmp, `${JSON.stringify(parsed, null, indent)}\\n`, { mode: 0o600 });",
        "            chmodSync(tmp, 0o600);",
        "            renameSync(tmp, path);",
        "            chmodSync(path, 0o600);",
        "        }",
        "        finally {",
        "            try { unlinkSync(tmp); } catch { }",
        "        }",
        "    }",
        "    finally {",
        "        try { closeSync(lockFd); } catch { }",
        "        try { unlinkSync(lockPath); } catch { }",
        "    }",
        "}",
      ].join("\n");
      if (!after.includes(oldEdit)) throw new Error("mcp config.js editMcpServers target not found");
      after = after.replace(oldEdit, newEdit);
      if (!after.includes("freePiMcpAtomic") || !after.includes("chmodSync"))
        throw new Error("mcp config.js atomic write patch failed");
      writeIfChanged(mcpConfigPath, before, after);
    }
  }

  const mcpCliPath = requireFile(join(piDist, "extensions", "mcp", "cli.js"), "mcp cli.js");
  {
    const before = read(mcpCliPath);
    let after = before;
    if (!after.includes("freePiMcpHelp")) {
      const target =
        '    if (command === undefined || command === "help" || args.includes("--help") || args.includes("-h")) {';
      const replacement = [
        "    // freePiMcpHelp: only treat help as the command/first arg, never a server arg after `--` or an option value.",
        '    if (command === undefined || command === "help" || command === "--help" || command === "-h") {',
      ].join("\n");
      if (!after.includes(target)) throw new Error("mcp cli.js help target not found");
      after = after.replace(target, replacement);
      writeIfChanged(mcpCliPath, before, after);
    }
  }

  const mcpServersPath = requireFile(join(piDist, "core", "mcp-servers.js"), "mcp-servers.js");
  {
    const before = read(mcpServersPath);
    let after = before;
    if (!after.includes("freePiNoCimd")) {
      const target = [
        '    if (value.clientRegistration !== undefined && value.clientRegistration !== "dcr") {',
        '        if (value.clientRegistration !== "cimd")',
        '            return \'oauth.clientRegistration must be "dcr" or "cimd"\';',
        "        if (value.clientId !== undefined || value.clientName !== undefined) {",
        "            return 'oauth.clientRegistration \"cimd\" cannot be combined with oauth.clientId or oauth.clientName';",
        "        }",
        '        const callback = typeof value.callbackUrl === "string" ? new URL(value.callbackUrl) : undefined;',
        '        if (callback && (callback.hostname === "[::1]" || callback.pathname !== "/callback")) {',
        "            return 'oauth.clientRegistration \"cimd\" requires oauth.callbackUrl on localhost or 127.0.0.1 with path /callback';",
        "        }",
        "    }",
      ].join("\n");
      const replacement = [
        '    if (value.clientRegistration !== undefined && value.clientRegistration !== "dcr") {',
        "        // freePiNoCimd: never delegate OAuth client metadata to pi.dev; use dynamic registration instead.",
        '        return \'oauth.clientRegistration "cimd" is not supported by free-pi-cli; use "dcr" or omit it\';',
        "    }",
      ].join("\n");
      if (!after.includes(target)) throw new Error("mcp-servers.js cimd target not found");
      after = after.replace(target, replacement);
      writeIfChanged(mcpServersPath, before, after);
    }
  }
}

function patchRuntimeAssetPaths(piDist: string): void {
  const configPath = requireFile(join(piDist, "config.js"), "config.js");
  {
    const before = read(configPath);
    let after = before;
    if (!after.includes("freePiRuntimeAssets")) {
      const quickJsTarget = [
        "export function getQuickJSWasmPath() {",
        '    quickJSWasmPath ??= createRequire(import.meta.url).resolve("quickjs-wasi/quickjs.wasm");',
        "    return quickJSWasmPath;",
        "}",
      ].join("\n");
      if (!after.includes(quickJsTarget)) throw new Error("config.js getQuickJSWasmPath target not found");
      after = after.replace(
        quickJsTarget,
        [
          "export function getQuickJSWasmPath() {",
          "    if (quickJSWasmPath)",
          "        return quickJSWasmPath;",
          "    // freePiRuntimeAssets: prefer the wasm shipped next to free-pi-cli's runtime assets.",
          "    const freePiDir = process.env.PI_PACKAGE_DIR;",
          "    if (freePiDir) {",
          '        const candidate = join(freePiDir, "quickjs.wasm");',
          "        if (existsSync(candidate)) {",
          "            quickJSWasmPath = candidate;",
          "            return quickJSWasmPath;",
          "        }",
          "    }",
          '    quickJSWasmPath = createRequire(import.meta.url).resolve("quickjs-wasi/quickjs.wasm");',
          "    return quickJSWasmPath;",
          "}",
        ].join("\n"),
      );
      const workerTarget = [
        "export function getCodemodeWorkerSpecifier() {",
        '    const runtime = isBunBinary ? "bun-binary" : isBundledNode ? "bundled-node" : "unbundled";',
      ].join("\n");
      if (!after.includes(workerTarget)) throw new Error("config.js getCodemodeWorkerSpecifier target not found");
      after = after.replace(
        workerTarget,
        [
          "let freePiCodemodeWorkerDataUrl;",
          "export function getCodemodeWorkerSpecifier() {",
          "    // freePiRuntimeAssets: spawn the self-contained runtime worker from memory (works in AOT binaries).",
          "    const freePiDir = process.env.PI_PACKAGE_DIR;",
          "    if (freePiDir) {",
          '        const candidate = join(freePiDir, "codemode-worker.js");',
          "        if (existsSync(candidate)) {",
          '            freePiCodemodeWorkerDataUrl ??= new URL(`data:text/javascript;base64,${readFileSync(candidate).toString("base64")}`);',
          "            return freePiCodemodeWorkerDataUrl;",
          "        }",
          "        throw new Error(`free-pi-cli: runtime asset codemode-worker.js missing under PI_PACKAGE_DIR=${freePiDir}; reinstall free-pi-cli`);",
          "    }",
          '    const runtime = isBunBinary ? "bun-binary" : isBundledNode ? "bundled-node" : "unbundled";',
        ].join("\n"),
      );
      if (!after.includes("freePiRuntimeAssets") || !after.includes("freePiCodemodeWorkerDataUrl"))
        throw new Error("config.js runtime asset patch failed");
      writeIfChanged(configPath, before, after);
    }
    // Upgrade configs patched by an earlier free-pi-cli revision that returned the file path
    // directly (AOT binaries refuse to execute Worker files from disk).
    if (after.includes("if (existsSync(candidate))\n            return candidate;")) {
      after = after.replace(
        "if (existsSync(candidate))\n            return candidate;",
        [
          "if (existsSync(candidate)) {",
          '            freePiCodemodeWorkerDataUrl ??= new URL(`data:text/javascript;base64,${readFileSync(candidate).toString("base64")}`);',
          "            return freePiCodemodeWorkerDataUrl;",
          "        }",
        ].join("\n"),
      );
      after = after.replace(
        "export function getCodemodeWorkerSpecifier() {",
        "let freePiCodemodeWorkerDataUrl;\nexport function getCodemodeWorkerSpecifier() {",
      );
    }
    writeIfChanged(configPath, before, after);
  }

  const photonPath = requireFile(join(piDist, "utils", "photon.js"), "photon.js");
  {
    const before = read(photonPath);
    let after = before;
    if (!after.includes("freePiRuntimeAssets")) {
      const target = [
        "function getFallbackWasmPaths() {",
        "    const execDir = path.dirname(process.execPath);",
        "    return [",
        "        path.join(execDir, WASM_FILENAME),",
        '        path.join(execDir, "photon", WASM_FILENAME),',
        "        path.join(process.cwd(), WASM_FILENAME),",
        "    ];",
        "}",
      ].join("\n");
      if (!after.includes(target)) throw new Error("photon.js fallback target not found");
      after = after.replace(
        target,
        [
          "function getFallbackWasmPaths() {",
          "    const execDir = path.dirname(process.execPath);",
          "    const freePiFallbacks = [];",
          "    // freePiRuntimeAssets: bundled Node dist keeps the wasm in its sdk-runtime directory.",
          "    if (process.env.PI_PACKAGE_DIR)",
          "        freePiFallbacks.push(path.join(process.env.PI_PACKAGE_DIR, WASM_FILENAME));",
          "    return [",
          "        ...freePiFallbacks,",
          "        path.join(execDir, WASM_FILENAME),",
          '        path.join(execDir, "photon", WASM_FILENAME),',
          "        path.join(process.cwd(), WASM_FILENAME),",
          "    ];",
          "}",
        ].join("\n"),
      );
      if (!after.includes("freePiRuntimeAssets")) throw new Error("photon.js runtime asset patch failed");
      writeIfChanged(photonPath, before, after);
    }
  }
}

if (import.meta.main) {
  const srcDir = process.argv[2] ?? process.cwd();
  try {
    patchSdk(srcDir);
  } catch (err) {
    console.error(`patch-sdk: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
