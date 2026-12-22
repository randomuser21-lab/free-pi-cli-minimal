import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSettingsManager } from "../src/pi-launch";
import { CONTEXT_WINDOW, compactionReserveTokens, compactionTargetTokens, contextWindowFor } from "../src/provider";

test("default free-pi models compact near 250k tokens instead of >800k", () => {
  const agentDir = mkdtempSync(join(tmpdir(), "freepi-compaction-"));
  const sm = buildSettingsManager(
    { agentDir } as never,
    [
      { id: "deepseek-v4-flash", name: "DeepSeek V4 Flash" },
      { id: "solar-mini-4", name: "Solar Mini 4" },
    ] as never,
    false,
  );
  const defaultThreshold =
    CONTEXT_WINDOW - sm.getCompactionReserveTokens({ provider: "free-pi", id: "deepseek-v4-flash" });
  expect(defaultThreshold).toBe(250_000);
  expect(defaultThreshold).toBeLessThanOrEqual(300_000);
  expect(defaultThreshold).toBeGreaterThanOrEqual(200_000);

  // Smaller contexts keep a proportional target and never get a non-positive threshold.
  const miniWindow = contextWindowFor("solar-mini-4");
  const miniThreshold = miniWindow - sm.getCompactionReserveTokens({ provider: "free-pi", id: "solar-mini-4" });
  expect(miniThreshold).toBe(compactionTargetTokens(miniWindow));
  expect(miniThreshold).toBeGreaterThan(0);
  expect(miniThreshold).toBeLessThan(miniWindow);
  expect(compactionReserveTokens(262_144)).toBeGreaterThan(0);
});
