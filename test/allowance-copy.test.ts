import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// New, unknown-age and non-GitHub accounts get a smaller (or no) daily cap, and a return bonus depends on later use,
// so no user-facing line may promise 15,000 credits (even "up to") or a comeback bonus.
const ROOT = join(import.meta.dir, "..");
const FILES = [
  "src/login-ux.ts",
  "src/commands.ts",
  "src/header.ts",
  "src/run.ts",
  "src/web-tools.ts",
  "src/refill-card.ts",
  "src/usage.ts",
  "src/vendor/pi-ads/errors.ts",
  "src/vendor/shared/credits.ts",
];

test("no user-facing string promises 15,000 credits a day or a comeback bonus", () => {
  const bad: string[] = [];
  for (const f of FILES) {
    readFileSync(join(ROOT, f), "utf8")
      .split("\n")
      .forEach((line, i) => {
        if (/^\s*(\/\/|\*|\/\*)/.test(line)) return;
        if (/15,000|comeback bonus/i.test(line)) bad.push(`${f}:${i + 1}`);
      });
  }
  expect(bad).toEqual([]);
});
