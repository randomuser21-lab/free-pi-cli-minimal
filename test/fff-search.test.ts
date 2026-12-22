import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fffEnabled, fffGlob, fffGrep, resetFffForTests, warmFff } from "../src/fff-search";
import { createToolAliasesExtension } from "../src/tool-aliases";

const origFff = process.env.FREEPI_FFF;
const dirs: string[] = [];
function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "freepi-fff-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  resetFffForTests();
  if (origFff === undefined) delete process.env.FREEPI_FFF;
  else process.env.FREEPI_FFF = origFff;
});
afterAll(() => {
  for (const dir of dirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

function makeRepo(): string {
  const dir = makeDir();
  mkdirSync(join(dir, "src", "nested"), { recursive: true });
  mkdirSync(join(dir, "docs"), { recursive: true });
  writeFileSync(
    join(dir, "src", "a.ts"),
    `${[
      "const first = 1;",
      "export const needleValue = 'a.b';",
      "const axb = 2; // axb marker",
      "// TODO one",
      `// long ${"x".repeat(700)}`,
    ].join("\n")}\n`,
  );
  writeFileSync(
    join(dir, "src", "b.ts"),
    `${["// TODO two", "export const value = 'a.b';", "function computeFunction123() {}"].join("\n")}\n`,
  );
  writeFileSync(join(dir, "src", "nested", "c.ts"), "// TODO three needleValue\n");
  writeFileSync(join(dir, "docs", "readme.md"), "// TODO docs\n");
  writeFileSync(join(dir, "root.ts"), "// TODO root\n");
  return dir;
}

const ctx = (cwd: string) => ({ cwd });

describe("fff hybrid search", () => {
  test("enabled by default and FREEPI_FFF opts out", async () => {
    expect(fffEnabled({})).toBe(true);
    for (const flag of ["0", "false", "no", "off", "OFF"]) {
      expect(fffEnabled({ FREEPI_FFF: flag })).toBe(false);
    }
    process.env.FREEPI_FFF = "0";
    const dir = makeRepo();
    expect(await warmFff(dir)).toBe(false);
    expect(await fffGrep(dir, { pattern: "TODO" }, undefined, ctx(dir))).toBeUndefined();
  });

  test("first call falls back immediately, then uses the warm index", async () => {
    const dir = makeRepo();
    expect(await fffGrep(dir, { pattern: "TODO" }, undefined, ctx(dir))).toBeUndefined();
    expect(await warmFff(dir)).toBe(true);
    const res = await fffGrep(dir, { pattern: "TODO" }, undefined, ctx(dir));
    expect(res).toBeDefined();
    expect(res!.content[0].text).toContain("src/a.ts:4: // TODO one");
    expect(res!.content[0].text).toContain("docs/readme.md:1: // TODO docs");
  });

  test("grep matches regex/literal/case semantics and skips unsupported options", async () => {
    const dir = makeRepo();
    expect(await warmFff(dir)).toBe(true);

    const regex = await fffGrep(dir, { pattern: "computeFunction\\d+" }, undefined, ctx(dir));
    expect(regex!.content[0].text).toContain("src/b.ts:3: function computeFunction123() {}");

    const literal = await fffGrep(dir, { pattern: "a.b", literal: true }, undefined, ctx(dir));
    expect(literal!.content[0].text).toContain("src/a.ts:2:");
    expect(literal!.content[0].text).toContain("src/b.ts:2:");
    expect(literal!.content[0].text).not.toContain("src/a.ts:3:");

    const regexDot = await fffGrep(dir, { pattern: "a.b" }, undefined, ctx(dir));
    expect(regexDot!.content[0].text).toContain("src/a.ts:3: const axb = 2; // axb marker");

    // Semantics fff cannot reproduce stay on rg/fd.
    expect(await fffGrep(dir, { pattern: "TODO", ignoreCase: true }, undefined, ctx(dir))).toBeUndefined();
    expect(await fffGrep(dir, { pattern: "TODO", glob: "*.ts" }, undefined, ctx(dir))).toBeUndefined();
    expect(await fffGrep(dir, { pattern: "TODO", context: 2 }, undefined, ctx(dir))).toBeUndefined();
    expect(await fffGrep(dir, { pattern: "TODO", path: "src" }, undefined, ctx(dir))).toBeUndefined();
    expect(await fffGrep(dir, { pattern: "TODO", path: "missing" }, undefined, ctx(dir))).toBeUndefined();
  });

  test("grep avoids fff query constraint syntax so path/glob tokens stay literal", async () => {
    const dir = makeRepo();
    expect(await warmFff(dir)).toBe(true);

    for (const pattern of [
      "src/ foo",
      "*.ts ALPHA",
      "ALPHA *.md",
      "foo src/",
      "under .* line",
      "foo [a-z]+ bar",
      "!node_modules TODO",
    ]) {
      expect(await fffGrep(dir, { pattern }, undefined, ctx(dir))).toBeUndefined();
    }

    // Plain phrases without constraint tokens and single-token patterns still use fff.
    const phrase = await fffGrep(dir, { pattern: "const first" }, undefined, ctx(dir));
    expect(phrase!.content[0].text).toContain("src/a.ts:1: const first = 1;");
    const singleToken = await fffGrep(dir, { pattern: "*.ts", literal: true }, undefined, ctx(dir));
    expect(singleToken).toBeDefined();
  });

  test("grep formats limits, long lines, no matches and abort", async () => {
    const dir = makeRepo();
    expect(await warmFff(dir)).toBe(true);

    const limited = await fffGrep(dir, { pattern: "TODO", limit: 2 }, undefined, ctx(dir));
    const limitedText = limited!.content[0].text;
    expect(limitedText).toContain("[2 matches limit reached. Use limit=4 for more, or refine pattern]");
    expect(limitedText.split("\n").filter((line) => line.includes("TODO"))).toHaveLength(2);
    expect(limited!.details?.matchLimitReached).toBe(2);

    const long = await fffGrep(dir, { pattern: "long" }, undefined, ctx(dir));
    const longText = long!.content[0].text;
    expect(longText).toContain(`src/a.ts:5: // long ${"x".repeat(492)}... [truncated]`);
    expect(longText).toContain("Some lines truncated to 500 chars. Use read tool to see full lines");
    expect(long!.details?.linesTruncated).toBe(true);

    const none = await fffGrep(dir, { pattern: "definitely_not_present_xyz" }, undefined, ctx(dir));
    expect(none!.content[0].text).toBe("No matches found");
    expect(none!.details).toBeUndefined();

    await expect(fffGrep(dir, { pattern: "TODO" }, AbortSignal.abort(), ctx(dir))).rejects.toThrow("Operation aborted");
  });

  test("tool aliases route grep and find through the ready fff index", async () => {
    const dir = makeRepo();
    expect(await warmFff(dir)).toBe(true);
    const tools: Record<string, any> = {};
    const pi = {
      registerTool: (tool: any) => (tools[tool.name] = tool),
      getSettings: () => ({}),
      on: () => {},
    };
    (createToolAliasesExtension() as { factory: (p: never) => void }).factory(pi as never);
    const toolCtx = {
      cwd: dir,
      model: undefined,
      sessionManager: { getSessionId: () => "s", getSessionFile: () => undefined },
    };
    const grepRes = await tools.grep.execute("id", { pattern: "computeFunction\\d+" }, undefined, undefined, toolCtx);
    expect(grepRes.content[0].text).toContain("src/b.ts:3: function computeFunction123() {}");
    const findRes = await tools.find.execute("id", { pattern: "src/**/*.ts" }, undefined, undefined, toolCtx);
    expect(findRes.content[0].text).toContain("src/a.ts");
    expect(findRes.content[0].text).toContain("src/nested/c.ts");
    expect(findRes.content[0].text).not.toContain("root.ts");
  });

  test("glob handles narrow paths, limits, no-match and broad-pattern fallback", async () => {
    const dir = makeRepo();
    expect(await warmFff(dir)).toBe(true);

    const all = await fffGlob(dir, { pattern: "src/**/*.ts" }, undefined, ctx(dir));
    const text = all!.content[0].text;
    expect(text).toContain("src/a.ts");
    expect(text).toContain("src/b.ts");
    expect(text).toContain("src/nested/c.ts");
    expect(text).not.toContain("root.ts");
    expect(all!.details).toBeUndefined();

    const limited = await fffGlob(dir, { pattern: "src/**/*.ts", limit: 1 }, undefined, ctx(dir));
    expect(limited!.content[0].text).toContain("1 results limit reached. Use limit=2 for more, or refine pattern");
    expect(limited!.content[0].text.split("\n").filter((line) => line.endsWith(".ts"))).toHaveLength(1);
    expect(limited!.details?.resultLimitReached).toBe(1);

    const none = await fffGlob(dir, { pattern: "src/absent/**/*.ts" }, undefined, ctx(dir));
    expect(none!.content[0].text).toBe("No files found matching pattern");

    // Broad globs and subdirectory roots stay on fd.
    expect(await fffGlob(dir, { pattern: "*.ts" }, undefined, ctx(dir))).toBeUndefined();
    expect(await fffGlob(dir, { pattern: "**/*.ts" }, undefined, ctx(dir))).toBeUndefined();
    expect(await fffGlob(dir, { pattern: "src/**/*.ts", path: "src" }, undefined, ctx(dir))).toBeUndefined();
    await expect(fffGlob(dir, { pattern: "src/**/*.ts" }, AbortSignal.abort(), ctx(dir))).rejects.toThrow(
      "Operation aborted",
    );
  });
});
