// Build-time patches for the pi SDK used by the compiled free-pi-cli installer.
// Kept in one idempotent script so install.sh, tests and future Node bundles apply the
// same patches. Bump CACHE_VERSION in install.sh whenever a patch changes.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

function read(path: string): string {
  return readFileSync(path, "utf8");
}

function writeIfChanged(path: string, before: string, after: string): void {
  if (after !== before) writeFileSync(path, after);
}

function requireFile(path: string, label: string): string {
  if (!existsSync(path)) throw new Error(`${label} not found: ${path}`);
  return path;
}

/** Applies every SDK patch under `<srcDir>/node_modules`. Idempotent. */
export function patchSdk(srcDir: string): void {
  const modules = join(srcDir, "node_modules");
  const piDist = join(modules, "@earendil-works", "pi-coding-agent", "dist");
  const interactiveDist = join(piDist, "modes", "interactive");

  // Dark theme only: the pi SDK always reads dark.json and light.json. Drop the light
  // built-in so only dark.json is needed and listed.
  const themePath = requireFile(join(interactiveDist, "theme", "theme.js"), "theme.js");
  const themeBefore = read(themePath);
  const themeAfter = themeBefore
    .split("\n")
    .filter(
      (line) =>
        !line.includes('const lightPath = path.join(themesDir, "light.json");') &&
        !line.includes('light: JSON.parse(stripBom(fs.readFileSync(lightPath, "utf-8"))),'),
    )
    .join("\n");
  writeIfChanged(themePath, themeBefore, themeAfter);

  // Remove the Theme row from the /settings menu (theme switching is disabled).
  const selectorPath = requireFile(join(interactiveDist, "components", "settings-selector.js"), "settings-selector.js");
  const selectorBefore = read(selectorPath);
  const selectorAfter = selectorBefore.replace(/\n\s*\{\s*id: "theme",[\s\S]*?new ThemeSubmenu\([^\n]*\),\s*\},/, "");
  if (selectorAfter.includes('id: "theme"')) throw new Error("failed to remove the theme setting");
  writeIfChanged(selectorPath, selectorBefore, selectorAfter);

  // The SDK eagerly imports all highlight.js languages in the background after the first
  // render (~180 ms CPU and ~10 MB RSS under Bun). The 21 common languages are already
  // registered eagerly; keep those and drop the all-languages call for this minimal fork.
  const interactivePath = requireFile(join(interactiveDist, "interactive-mode.js"), "interactive-mode.js");
  const interactiveBefore = read(interactivePath);
  const interactiveAfter = interactiveBefore.replace(
    /\n\s*void loadAllHighlightLanguages\(\)\.then\(\(\) => \{[\s\S]*?\}\);/,
    "\n        // loadAllHighlightLanguages disabled in free-pi-cli minimal build",
  );
  writeIfChanged(interactivePath, interactiveBefore, interactiveAfter);

  // Gravity's pixel SDK imports axios at module load only for its unused GravityClient ad API;
  // the terminal pixel itself uses fetch. Stubbing that import removes ~90 ms and the axios
  // module graph from every compiled startup while keeping the Gravity SDK pixel intact.
  const gravityDist = join(modules, "@gravity-ai", "api", "dist");
  const gravityStub =
    'const axios = { create() { throw new Error("GravityClient is not used by free-pi-cli"); }, isAxiosError() { return false; } };';
  const gravityMjs = join(gravityDist, "index.mjs");
  if (existsSync(gravityMjs)) {
    const before = read(gravityMjs);
    const after = before.replace('import axios from "axios";', gravityStub);
    writeIfChanged(gravityMjs, before, after);
  }
  const gravityCjs = join(gravityDist, "index.js");
  if (existsSync(gravityCjs)) {
    const before = read(gravityCjs);
    const needle = 'var import_axios = __toESM(require("axios"));';
    const after = before.replace(
      needle,
      'var import_axios = { default: { create() { throw new Error("GravityClient is not used by free-pi-cli"); }, isAxiosError() { return false; } } };',
    );
    writeIfChanged(gravityCjs, before, after);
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
      `${catchCleanup}\n                delete block.parsedAt;\n                delete block.parsedLen;`,
    );
    writeIfChanged(openAiCompletionsPath, completionsBefore, completionsAfter);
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
