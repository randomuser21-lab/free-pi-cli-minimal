import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { patchEditDiffFast } from "../scripts/patch-sdk";
import { createPristineSdkRoot } from "./sdk-pristine";

const PKG_DIR = join(import.meta.dir, "..");
let pristineRoot: string;
const tempDirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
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

async function loadEditDiffModule(patched: boolean) {
  const root = tempDir("freepi-edit-fast-");
  const piDist = join(root, "pi-dist");
  const files = [
    "core/tools/edit.js",
    "core/tools/edit-diff.js",
    "core/tools/path-utils.js",
    "utils/paths.js",
    "utils/child-process.js",
    "utils/text.js",
  ];
  const sdkDist = join(pristineRoot, "node_modules/@earendil-works/pi-coding-agent/dist");
  for (const rel of files) {
    const dest = join(piDist, rel);
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(join(sdkDist, rel), dest);
  }
  writeFileSync(join(root, "package.json"), JSON.stringify({ type: "module" }));
  symlinkSync(join(PKG_DIR, "node_modules"), join(root, "node_modules"), "dir");
  if (patched) patchEditDiffFast(piDist);
  return import(pathToFileURL(join(piDist, "core/tools/edit-diff.js")).href);
}

const loadPatchedEditDiff = () => loadEditDiffModule(true);
const originalEditDiffModule = () => loadEditDiffModule(false);

describe("fast bounded edit diff", () => {
  test("matches the original output for common edits", async () => {
    const [patched, original] = await Promise.all([loadPatchedEditDiff(), originalEditDiffModule()]);
    const lines = Array.from({ length: 400 }, (_, i) => `line ${i}: abcdef ${i * 7}`);
    const oldContent = `${lines.join("\n")}\n`;
    const cases: Array<[string, string]> = [
      ["one line", oldContent.replace("line 10: abcdef 70\n", "CHANGED\n")],
      ["five lines", `${lines.map((l, i) => (i >= 10 && i < 15 ? `X${i}` : l)).join("\n")}\n`],
      [
        "block",
        oldContent.replace(
          lines.slice(100, 200).join("\n"),
          Array.from({ length: 100 }, (_, i) => `NEW ${i}`).join("\n"),
        ),
      ],
      ["no trailing newline", oldContent.slice(0, -1).replace("line 5:", "X5:")],
    ];
    for (const [name, newContent] of cases) {
      const a = original.generateDiffString(oldContent, newContent);
      const b = patched.generateDiffString(oldContent, newContent);
      expect(b.diff, name).toBe(a.diff);
      expect(b.firstChangedLine, name).toBe(a.firstChangedLine);
    }
  });

  test("window hint produces the same diff as the full diff and avoids full-file Myers work", async () => {
    const patched = await loadPatchedEditDiff();
    const lines = Array.from({ length: 40000 }, (_, i) => `line ${i}: abcdefghijklmnopqrstuvwxyz 0123456789`);
    const content = `${lines.join("\n")}\n`;
    const oldText = lines[30000]!;
    const newText = `CHANGED ${oldText}`;
    const result = patched.applyEditsToNormalizedContent(content, [{ oldText, newText }], "f.txt");
    expect(result.hint).toEqual({
      oldStart: content.indexOf(oldText),
      oldEnd: content.indexOf(oldText) + oldText.length,
      newEnd: content.indexOf(oldText) + newText.length,
    });
    const withHint = patched.generateDiffString(result.baseContent, result.newContent, 4, result.hint);
    const withoutHint = patched.generateDiffString(result.baseContent, result.newContent);
    expect(withHint.diff).toBe(withoutHint.diff);
    expect(withHint.firstChangedLine).toBe(withoutHint.firstChangedLine);
  });

  test("window hint matches the full diff for two far-apart edits", async () => {
    const patched = await loadPatchedEditDiff();
    const lines = Array.from({ length: 2000 }, (_, i) => `line ${i}: abcdef ${i}`);
    const content = `${lines.join("\n")}\n`;
    const first = lines[10]!;
    const second = lines[1900]!;
    const result = patched.applyEditsToNormalizedContent(
      content,
      [
        { oldText: first, newText: `FIRST ${first}` },
        { oldText: second, newText: `SECOND ${second}` },
      ],
      "f.txt",
    );
    const withHint = patched.generateDiffString(result.baseContent, result.newContent, 4, result.hint);
    const withoutHint = patched.generateDiffString(result.baseContent, result.newContent);
    expect(withHint.diff).toBe(withoutHint.diff);
    expect(withHint.firstChangedLine).toBe(withoutHint.firstChangedLine);
  });

  test("exact matches skip whole-file fuzzy normalization and keep fuzzy matching working", async () => {
    const patched = await loadPatchedEditDiff();
    const big = `${"plain ascii line\n".repeat(200000)}needle line\n`;
    const exact = patched.applyEditsToNormalizedContent(big, [{ oldText: "needle line", newText: "changed" }], "p");
    expect(exact.hint).toBeDefined();
    expect(exact.newContent).toContain("changed");
    const fuzzy = patched.applyEditsToNormalizedContent(
      'const label = "smart“quote”";\n',
      [{ oldText: 'smart"quote"', newText: "ascii" }],
      "p",
    );
    expect(fuzzy.hint).toBeUndefined();
    expect(fuzzy.newContent).toContain("ascii");
    expect(() => patched.applyEditsToNormalizedContent("axbxc\n", [{ oldText: "x", newText: "y" }], "p")).toThrow(
      /Found 2 occurrences/,
    );
    expect(() =>
      patched.applyEditsToNormalizedContent("a xx b xx c\n", [{ oldText: "xx", newText: "y" }], "p"),
    ).toThrow(/Found 2 occurrences/);
  });

  test("empty fuzzy oldText reports not found instead of looping", async () => {
    const patched = await loadPatchedEditDiff();
    expect(() =>
      patched.applyEditsToNormalizedContent("if x:\n    pass\n", [{ oldText: "\t", newText: "    " }], "h.py"),
    ).toThrow(/Could not find the exact text/);
    expect(() =>
      patched.applyEditsToNormalizedContent(
        "a\nb\n",
        [
          { oldText: "a", newText: "A" },
          { oldText: "\u00a0", newText: " " },
        ],
        "h.py",
      ),
    ).toThrow(/Could not find edits\[1\]/);
    expect(() => patched.applyEditsToNormalizedContent("a\nb\n", [{ oldText: "   ", newText: "x" }], "h.py")).toThrow(
      /Could not find the exact text/,
    );
  });

  test("diff line numbers stay correct when a blank line opens the context window", async () => {
    const [patched, original] = await Promise.all([loadPatchedEditDiff(), originalEditDiffModule()]);
    const content = [
      "const a = 1;",
      "",
      "function f() {",
      "const x = 1;",
      "const y = 2;",
      "return x + y;",
      "}",
      "",
    ].join("\n");
    const result = patched.applyEditsToNormalizedContent(
      content,
      [{ oldText: "return x + y;", newText: "return x + y + 1;" }],
      "f.js",
    );
    const expected = original.generateDiffString(result.baseContent, result.newContent);
    const withHint = patched.generateDiffString(result.baseContent, result.newContent, 4, result.hint);
    expect(withHint.diff).toBe(expected.diff);
    expect(withHint.firstChangedLine).toBe(expected.firstChangedLine);
  });
});
