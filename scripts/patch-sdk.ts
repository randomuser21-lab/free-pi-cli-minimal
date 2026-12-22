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

  // O1: edit.js computed details.patch (never read) and duplicated the diff in session data.
  const editPath = requireFile(join(piDist, "core", "tools", "edit.js"), "edit.js");
  const editBefore = read(editPath);
  let editAfter = editBefore;
  const editMarker = "freePiEditNoPatch";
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
    writeIfChanged(editPath, editBefore, editAfter);
  }

  // O1 + O7: bound Myers diff work with a prefix/suffix block fallback, and normalize the
  // edited content once per call instead of once per replacement.
  const editDiffPath = requireFile(join(piDist, "core", "tools", "edit-diff.js"), "edit-diff.js");
  const editDiffBefore = read(editDiffPath);
  let editDiffAfter = editDiffBefore;
  if (!editDiffAfter.includes("freePiBlockParts")) {
    const helper = [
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
      "",
    ].join("\n");
    const diffMarker = "export function generateDiffString(";
    if (!editDiffAfter.includes(diffMarker)) throw new Error("edit-diff.js generateDiffString target not found");
    editDiffAfter = editDiffAfter.replace(diffMarker, helper + diffMarker);
    const diffNeedle = "    const parts = Diff.diffLines(oldContent, newContent);";
    if (!editDiffAfter.includes(diffNeedle)) throw new Error("edit-diff.js diffLines target not found");
    editDiffAfter = editDiffAfter.replace(
      diffNeedle,
      [
        "    // freePiBlockParts: cap Myers diff work; fall back to prefix/suffix block parts for huge edits.",
        "    const parts = Diff.diffLines(oldContent, newContent, { maxEditLength: freePiMaxDiffEditLength }) ?? freePiBlockParts(oldContent, newContent);",
      ].join("\n"),
    );
  }
  if (!editDiffAfter.includes("freePiCountOnce")) {
    const fuzzyHeader = "export function fuzzyFindText(content, oldText) {";
    if (!editDiffAfter.includes(fuzzyHeader)) throw new Error("edit-diff.js fuzzyFindText target not found");
    editDiffAfter = editDiffAfter.replace(
      fuzzyHeader,
      "export function fuzzyFindText(content, oldText, fuzzyContentOverride) {",
    );
    const fuzzyNormalize = [
      "    const fuzzyContent = normalizeForFuzzyMatch(content);",
      "    const fuzzyOldText = normalizeForFuzzyMatch(oldText);",
    ].join("\n");
    if (!editDiffAfter.includes(fuzzyNormalize)) throw new Error("edit-diff.js fuzzy normalize target not found");
    editDiffAfter = editDiffAfter.replace(
      fuzzyNormalize,
      [
        "    const fuzzyContent = fuzzyContentOverride ?? normalizeForFuzzyMatch(content);",
        "    const fuzzyOldText = normalizeForFuzzyMatch(oldText);",
      ].join("\n"),
    );
    const countBlock = [
      "function countOccurrences(content, oldText) {",
      "    const fuzzyContent = normalizeForFuzzyMatch(content);",
      "    const fuzzyOldText = normalizeForFuzzyMatch(oldText);",
      "    return fuzzyContent.split(fuzzyOldText).length - 1;",
      "}",
    ].join("\n");
    if (!editDiffAfter.includes(countBlock)) throw new Error("edit-diff.js countOccurrences target not found");
    editDiffAfter = editDiffAfter.replace(
      countBlock,
      [
        "function countOccurrences(fuzzyContent, fuzzyOldText) {",
        "    // freePiCountOnce: both arguments are already normalized by applyEditsToNormalizedContent.",
        "    return fuzzyContent.split(fuzzyOldText).length - 1;",
        "}",
      ].join("\n"),
    );
    const applyBlock = [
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
    ].join("\n");
    if (!editDiffAfter.includes(applyBlock)) throw new Error("edit-diff.js applyEdits target not found");
    editDiffAfter = editDiffAfter.replace(
      applyBlock,
      [
        "    // freePiCountOnce: normalize the whole file at most once and reuse it for matching and duplicate checks.",
        "    const fuzzyNormalizedContent = normalizeForFuzzyMatch(normalizedContent);",
        "    const initialMatches = normalizedEdits.map((edit) =>",
        "        fuzzyFindText(normalizedContent, edit.oldText, fuzzyNormalizedContent),",
        "    );",
        "    const usedFuzzyMatch = initialMatches.some((match) => match.usedFuzzyMatch);",
        "    const replacementBaseContent = usedFuzzyMatch ? fuzzyNormalizedContent : normalizedContent;",
        "    const matchedEdits = [];",
        "    for (let i = 0; i < normalizedEdits.length; i++) {",
        "        const edit = normalizedEdits[i];",
        "        const matchResult = fuzzyFindText(replacementBaseContent, edit.oldText, fuzzyNormalizedContent);",
        "        if (!matchResult.found) {",
        "            throw getNotFoundError(path, i, normalizedEdits.length);",
        "        }",
        "        const occurrences = countOccurrences(fuzzyNormalizedContent, normalizeForFuzzyMatch(edit.oldText));",
      ].join("\n"),
    );
  }
  writeIfChanged(editDiffPath, editDiffBefore, editDiffAfter);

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
        "        const streamsPaused = () => Boolean(child.stdout?.isPaused?.() || child.stderr?.isPaused?.());",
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
  if (!sessionManagerAfter.includes("freePiLineByLine")) {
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
    writeIfChanged(sessionManagerPath, sessionManagerBefore, sessionManagerAfter);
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
