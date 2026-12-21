import { describe, expect, test } from "bun:test";
import { formatUserPromptLines } from "../src/cli-chrome";

describe("cli-chrome visual primitives", () => {
  test("formatUserPromptLines strips full-width background SGR and prefixes › chevron", () => {
    const raw = [
      "\x1b[48;2;30;45;60m   \x1b[0m",
      "\x1b[48;2;30;45;60m make a sage mug photo   \x1b[0m",
      "\x1b[48;2;30;45;60m and an icon set         \x1b[0m",
      "",
    ];
    const out = formatUserPromptLines(raw, { noColor: true });
    expect(out).toEqual(["› make a sage mug photo", "  and an icon set"]);
    for (const l of out) expect(l).not.toContain("\x1b[48;");
  });
});
