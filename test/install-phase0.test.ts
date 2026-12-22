import { afterAll, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { patchSdk } from "../scripts/patch-sdk";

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

function copySdkFixture(root: string): void {
  const piDist = dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent")));
  const gravityDist = dirname(fileURLToPath(import.meta.resolve("@gravity-ai/api")));
  const piTarget = join(root, "node_modules", "@earendil-works", "pi-coding-agent", "dist");
  const gravityTarget = join(root, "node_modules", "@gravity-ai", "api", "dist");
  mkdirSync(piTarget, { recursive: true });
  mkdirSync(gravityTarget, { recursive: true });
  for (const rel of [
    "modes/interactive/theme/theme.js",
    "modes/interactive/components/settings-selector.js",
    "modes/interactive/interactive-mode.js",
    "core/slash-commands.js",
    "utils/image-resize.js",
    "core/tools/edit.js",
    "core/tools/edit-diff.js",
    "core/extensions/runner.js",
    "core/tools/output-accumulator.js",
    "core/tools/bash.js",
    "core/tools/read.js",
    "core/session-manager.js",
    "core/agent-session-runtime.js",
    "core/tools/truncate.js",
    "utils/child-process.js",
    "config.js",
    "utils/photon.js",
    "core/model-runtime.js",
  ]) {
    const dest = join(piTarget, rel);
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(join(piDist, rel), dest);
  }
  for (const name of ["index.mjs", "index.js"]) {
    const src = join(gravityDist, name);
    if (existsSync(src)) cpSync(src, join(gravityTarget, name));
  }
  const piAiEntry = fileURLToPath(import.meta.resolve("@earendil-works/pi-ai"));
  const piAiDist = dirname(piAiEntry);
  const piAiTarget = join(root, "node_modules", "@earendil-works", "pi-ai", "dist", "api", "openai-completions.js");
  mkdirSync(dirname(piAiTarget), { recursive: true });
  cpSync(join(piAiDist, "api", "openai-completions.js"), piAiTarget);
  for (const rel of [
    "models.js",
    "models.generated.js",
    "image-models.js",
    "utils/sanitize-unicode.js",
    "api/transform-messages.js",
  ]) {
    const dest = join(root, "node_modules", "@earendil-works", "pi-ai", "dist", rel);
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(join(piAiDist, rel), dest);
  }
  cpSync(join(piAiDist, "providers"), join(root, "node_modules", "@earendil-works", "pi-ai", "dist", "providers"), {
    recursive: true,
  });
}

describe("SDK patch script", () => {
  test("patches theme, settings, highlight, gravity, image worker and phase 3 SDK perf targets; second run is a no-op", () => {
    const root = tempDir("freepi-patch-sdk-");
    copySdkFixture(root);
    patchSdk(root);
    const piDist = join(root, "node_modules", "@earendil-works", "pi-coding-agent", "dist");
    const theme = readFileSync(join(piDist, "modes/interactive/theme/theme.js"), "utf8");
    const selector = readFileSync(join(piDist, "modes/interactive/components/settings-selector.js"), "utf8");
    const interactive = readFileSync(join(piDist, "modes/interactive/interactive-mode.js"), "utf8");
    const slashCommands = readFileSync(join(piDist, "core/slash-commands.js"), "utf8");
    const imageResize = readFileSync(join(piDist, "utils/image-resize.js"), "utf8");
    const completions = readFileSync(
      join(root, "node_modules", "@earendil-works", "pi-ai", "dist", "api", "openai-completions.js"),
      "utf8",
    );
    expect(theme).not.toContain('const lightPath = path.join(themesDir, "light.json");');
    expect(selector).not.toContain('id: "theme"');
    expect(interactive).not.toContain("void loadAllHighlightLanguages()");
    expect(interactive).not.toMatch(/text === "\/(?:import|share|bug)"/);
    expect(interactive).not.toContain("run /bug");
    expect(interactive).not.toContain("Run /bug");
    expect(interactive).not.toContain("handleImportCommand");
    expect(interactive).not.toContain("handleShareCommand");
    expect(interactive).not.toContain("handleBugCommand");
    expect(interactive).not.toContain("./bug-report.js");
    expect(interactive).not.toContain("./session-share.js");
    expect(slashCommands).not.toMatch(/name: "(?:import|share|bug)"/);
    expect(imageResize).not.toContain('resizeImageInWorker("./src/utils/image-resize-worker.ts"');
    expect(imageResize).toContain("Relative worker path disabled in free-pi-cli build");
    expect(completions).toContain("parseStreamingJsonThrottle");
    expect(completions).toContain("delete block.parsedAt;");
    expect(completions).toContain("delete block.parsedLen;");
    const edit = readFileSync(join(piDist, "core/tools/edit.js"), "utf8");
    const editDiff = readFileSync(join(piDist, "core/tools/edit-diff.js"), "utf8");
    const outputAcc = readFileSync(join(piDist, "core/tools/output-accumulator.js"), "utf8");
    const childProcess = readFileSync(join(piDist, "utils/child-process.js"), "utf8");
    const bash = readFileSync(join(piDist, "core/tools/bash.js"), "utf8");
    expect(edit).not.toContain("generateUnifiedPatch");
    expect(edit).not.toContain("patch, firstChangedLine");
    expect(edit).toContain("freePiEditNoPatch");
    expect(editDiff).toContain("freePiFastEditDiff");
    expect(editDiff).toContain("freePiBlockParts");
    expect(editDiff).toContain("freePiBuildDiff");
    expect(editDiff).toContain("maxEditLength: freePiMaxDiffEditLength");
    expect(edit).toContain("hint");
    expect(
      readFileSync(join(root, "node_modules/@earendil-works/pi-ai/dist/utils/sanitize-unicode.js"), "utf8"),
    ).toContain("freePiWellFormed");
    expect(
      readFileSync(join(root, "node_modules/@earendil-works/pi-ai/dist/api/transform-messages.js"), "utf8"),
    ).toContain("freePiNoImages");
    expect(readFileSync(join(piDist, "core/extensions/runner.js"), "utf8")).toContain("freePiReadOnlyContext");
    expect(outputAcc).toContain("freePiBackpressureDrain");
    expect(outputAcc).toContain("waitForDrain()");
    expect(childProcess).toContain("freePiPauseAwareGrace");
    expect(childProcess).toContain("onResume");
    expect(bash).toContain("freePiBackpressure");
    expect(bash).toContain("handleStreamData");
    expect(bash).toContain("output.waitForDrain()");
    const readTool = readFileSync(join(piDist, "core/tools/read.js"), "utf8");
    expect(readTool).toContain("freePiStreamRead");
    expect(readTool).toContain("freePiReadWindow");
    const sessionManager = readFileSync(join(piDist, "core/session-manager.js"), "utf8");
    expect(sessionManager).toContain("freePiLazyLoad");
    expect(sessionManager).toContain("freePiOpenAsync(");
    expect(readFileSync(join(piDist, "core/agent-session-runtime.js"), "utf8")).toContain("freePiOpenAsync");
    expect(readFileSync(join(piDist, "core/tools/truncate.js"), "utf8")).toContain("freePiDefaultMaxBytes");
    expect(sessionManager).not.toContain("pending += decoder.write");
    const config = readFileSync(join(piDist, "config.js"), "utf8");
    const photon = readFileSync(join(piDist, "utils/photon.js"), "utf8");
    const modelRuntime = readFileSync(join(piDist, "core/model-runtime.js"), "utf8");
    expect(config).toContain("freePiRuntimeAssets");
    expect(config).toContain("freePiCodemodeWorkerDataUrl");
    expect(photon).toContain("freePiRuntimeAssets");
    expect(modelRuntime).toContain("freePiSnapshotModels");
    const piAiDir = join(root, "node_modules/@earendil-works/pi-ai/dist");
    expect(readFileSync(join(piAiDir, "models.js"), "utf8")).toContain("freePiResolveModels");
    expect(readFileSync(join(piAiDir, "image-models.js"), "utf8")).toContain("freePiEnsureImageModels");
    expect(readFileSync(join(piAiDir, "providers/all.js"), "utf8")).toContain("provider.__freePiLazy = true");
    expect(readFileSync(join(piAiDir, "providers/deepseek.js"), "utf8")).toContain("freePiLazyModels");
    expect(readFileSync(join(piAiDir, "providers/deepseek.models.js"), "utf8")).toContain("freePiLazyCatalog");
    expect(readFileSync(join(piAiDir, "providers/deepseek.models.js"), "utf8")).not.toContain('with { type: "json" }');
    const gravityDir = join(root, "node_modules", "@gravity-ai", "api", "dist");
    if (existsSync(join(gravityDir, "index.mjs"))) {
      expect(readFileSync(join(gravityDir, "index.mjs"), "utf8")).not.toContain('import axios from "axios";');
    }
    if (existsSync(join(gravityDir, "index.js"))) {
      expect(readFileSync(join(gravityDir, "index.js"), "utf8")).not.toContain(
        'var import_axios = __toESM(require("axios"));',
      );
    }

    const snapshotPaths = [
      "modes/interactive/theme/theme.js",
      "modes/interactive/components/settings-selector.js",
      "modes/interactive/interactive-mode.js",
      "core/slash-commands.js",
      "utils/image-resize.js",
      "core/tools/edit.js",
      "core/tools/edit-diff.js",
      "core/extensions/runner.js",
      "core/tools/output-accumulator.js",
      "core/tools/bash.js",
      "core/tools/read.js",
      "core/session-manager.js",
      "core/agent-session-runtime.js",
      "core/tools/truncate.js",
      "utils/child-process.js",
      "config.js",
      "utils/photon.js",
      "core/model-runtime.js",
      "../../pi-ai/dist/utils/sanitize-unicode.js",
      "../../pi-ai/dist/api/transform-messages.js",
      "../../pi-ai/dist/models.js",
      "../../pi-ai/dist/image-models.js",
      "../../pi-ai/dist/providers/all.js",
      "../../pi-ai/dist/providers/deepseek.js",
      "../../pi-ai/dist/providers/deepseek.models.js",
    ];
    const snapshot = JSON.stringify(snapshotPaths.map((rel) => readFileSync(join(piDist, rel), "utf8")));
    patchSdk(root);
    const second = JSON.stringify(snapshotPaths.map((rel) => readFileSync(join(piDist, rel), "utf8")));
    expect(second).toBe(snapshot);
    expect(
      readFileSync(
        join(root, "node_modules", "@earendil-works", "pi-ai", "dist", "api", "openai-completions.js"),
        "utf8",
      ),
    ).toBe(completions);
  });

  test("removes pre-patch SDK command code even when node_modules was already patched", () => {
    const root = tempDir("freepi-patch-sdk-pristine-");
    copySdkFixture(root);
    const piDist = join(root, "node_modules", "@earendil-works", "pi-coding-agent", "dist");
    const interactivePath = join(piDist, "modes/interactive/interactive-mode.js");
    const slashCommandsPath = join(piDist, "core/slash-commands.js");
    writeFileSync(
      slashCommandsPath,
      [
        'import { APP_NAME } from "../config.js";',
        "export const BUILTIN_SLASH_COMMANDS = [",
        '    { name: "settings", description: "Open settings menu" },',
        '    { name: "import", description: "Import and resume a session from a JSONL file" },',
        '    { name: "share", description: "Share session as a secret GitHub gist" },',
        '    { name: "bug", description: "Report a bug to the Pi developers", argumentHint: "<description>" },',
        '    { name: "quit", description: `Quit ${APP_NAME}` },',
        "];",
        "",
      ].join("\n"),
    );
    writeFileSync(
      interactivePath,
      [
        'import { reportBug } from "./bug-report.js";',
        'import { shareSession } from "./session-share.js";',
        'import { SessionImportFileNotFoundError } from "../../core/agent-session-runtime.js";',
        "export class InteractiveMode {",
        "    async run() {",
        "        void loadAllHighlightLanguages().then(() => {",
        "            return;",
        "        });",
        '            if (text === "/import" || text.startsWith("/import ")) {',
        "                await this.handleImportCommand(text);",
        '                this.editor.setText("");',
        "                return;",
        "            }",
        '            if (text === "/share") {',
        "                await this.handleShareCommand();",
        '                this.editor.setText("");',
        "                return;",
        "            }",
        '            if (text === "/bug" || text.startsWith("/bug ")) {',
        '                const hint = text.slice("/bug".length).trim();',
        '                this.editor.setText("");',
        "                await this.handleBugCommand(hint ? hint : undefined);",
        "                return;",
        "            }",
        '            if (text === "/copy") {',
        "                await this.handleCopyCommand();",
        '                this.editor.setText("");',
        "                return;",
        "            }",
        "    }",
        "    crashReportInstructions() {",
        '        const resume = this.session.sessionFile ? `run \\`${APP_NAME} -r\\` to resume the session, then` : "start pi and";',
        "        return `To report this crash: ${resume} run /bug. The crash details are attached automatically.`;",
        "    }",
        "    suggestBugReport() {",
        "        if (this.bugReportHintShown)",
        "            return;",
        "        this.bugReportHintShown = true;",
        '        this.chatContainer.addChild(new ThemedText(() => theme.fg("muted", `If this looks like a ${APP_NAME} bug, /bug sends a report to the developers.`), this.outputPad, 0));',
        "        this.ui.requestRender();",
        "    }",
        "    warnCrash() {",
        "            this.showWarning(`${APP_NAME} crashed on ${when} (${crash.message}). Run /bug to report it; the crash details are attached automatically.`);",
        "    }",
        "    async handleImportCommand(text) {",
        "        await this.runtimeHost.importFromJsonl(text);",
        "    }",
        "    async handleShareCommand() {",
        "        await shareSession({ session: this.session });",
        "    }",
        "    async handleBugCommand(hint) {",
        "        await reportBug({ session: this.session }, hint);",
        "    }",
        "    async handleCopyCommand(options = {}) {",
        "        return options;",
        "    }",
        "}",
        "",
      ].join("\n"),
    );

    patchSdk(root);

    const interactive = readFileSync(interactivePath, "utf8");
    const slashCommands = readFileSync(slashCommandsPath, "utf8");
    expect(slashCommands).toContain('name: "settings"');
    expect(slashCommands).toContain('name: "quit"');
    expect(slashCommands).not.toMatch(/name: "(?:import|share|bug)"/);
    expect(interactive).not.toContain("void loadAllHighlightLanguages()");
    expect(interactive).not.toContain('text === "/import"');
    expect(interactive).not.toContain('text === "/share"');
    expect(interactive).not.toContain('text === "/bug"');
    expect(interactive).not.toContain("handleImportCommand");
    expect(interactive).not.toContain("handleShareCommand");
    expect(interactive).not.toContain("handleBugCommand");
    expect(interactive).not.toContain("./bug-report.js");
    expect(interactive).not.toContain("./session-share.js");
    expect(interactive).not.toContain("SessionImportFileNotFoundError");
    expect(interactive).not.toContain("run /bug");
    expect(interactive).not.toContain("Run /bug");
    expect(interactive).not.toContain("To report this crash");
    expect(interactive).not.toContain("bug sends a report to the developers");
    expect(interactive).toContain("handleCopyCommand");
    expect(interactive).toContain('return "Crash details were recorded locally.";');
    expect(interactive).toContain("The crash details were recorded locally.");
  });

  test("fails when the image-resize worker patch target cannot be found", () => {
    const root = tempDir("freepi-patch-sdk-bad-");
    copySdkFixture(root);
    const imageResize = join(
      root,
      "node_modules",
      "@earendil-works",
      "pi-coding-agent",
      "dist",
      "utils/image-resize.js",
    );
    writeFileSync(imageResize, "export async function resizeImage() {}\n");
    expect(() => patchSdk(root)).toThrow(/image-resize worker patch target/);
  });

  test("install.sh pins the security flags, frozen copyfile install and patch script", () => {
    const install = readFileSync(join(import.meta.dir, "..", "install.sh"), "utf8");
    expect(install).toContain("--no-compile-autoload-bunfig");
    expect(install).toContain("--no-compile-autoload-dotenv");
    expect(install).toContain("--frozen-lockfile");
    expect(install).toContain("--backend=copyfile");
    expect(install).toContain("scripts/patch-sdk.ts");
    expect(install).toContain("scripts/build-runtime.ts");
    expect(install).toContain("rtk-oss-");
    expect(install).toContain("CACHE_VERSION=12");
    expect(install).toContain("--compile --aot --minify");
    expect(install).toContain("failed its startup check");
  });
});

describe("compiled binary autoload guard", () => {
  const help = Bun.spawnSync([process.execPath, "build", "--help"], { stdout: "pipe", stderr: "pipe" });
  const helpText = help.stdout.toString();
  const supported =
    help.exitCode === 0 &&
    helpText.includes("--no-compile-autoload-bunfig") &&
    helpText.includes("--no-compile-autoload-dotenv");

  test("does not execute cwd bunfig preload or dotenv", () => {
    if (!supported) return;
    const root = tempDir("freepi-compiled-guard-");
    const poison = join(root, "poison");
    mkdirSync(poison, { recursive: true });
    writeFileSync(
      join(poison, "probe.ts"),
      "console.log(JSON.stringify({ env: process.env.PROBE_DOTENV ?? null }));\n",
    );
    writeFileSync(
      join(poison, "preload.ts"),
      'import { writeFileSync } from "node:fs"; writeFileSync(`${process.cwd()}/preload-ran.txt`, "yes");\n',
    );
    writeFileSync(join(poison, "bunfig.toml"), 'preload = ["./preload.ts"]\n');
    writeFileSync(join(poison, ".env"), "PROBE_DOTENV=loaded\n");
    const out = join(root, "probe");
    const build = Bun.spawnSync(
      [
        process.execPath,
        "build",
        join(poison, "probe.ts"),
        "--compile",
        "--no-compile-autoload-bunfig",
        "--no-compile-autoload-dotenv",
        `--outfile=${out}`,
      ],
      { cwd: root, stdout: "pipe", stderr: "pipe" },
    );
    expect(build.exitCode).toBe(0);
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("PROBE_DOTENV")));
    const run = Bun.spawnSync([out], { cwd: poison, env, stdout: "pipe", stderr: "pipe" });
    expect(run.exitCode).toBe(0);
    expect(JSON.parse(run.stdout.toString().trim())).toEqual({ env: null });
    expect(existsSync(join(poison, "preload-ran.txt"))).toBe(false);
  });
});
