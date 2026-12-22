import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";

describe("lazy built-in provider catalogs", () => {
  test("keeps every provider registered for /login while materializing only configured catalogs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "freepi-lazy-providers-"));
    const savedDeepseek = process.env.DEEPSEEK_API_KEY;
    delete process.env.DEEPSEEK_API_KEY;
    try {
      const authPath = join(dir, "auth.json");
      const runtime = await ModelRuntime.create({ authPath, modelsPath: null, refreshOnCreate: true });
      expect(runtime.getProviders().length).toBeGreaterThanOrEqual(40);
      expect(runtime.getProvider("openai")).toBeDefined();
      expect(runtime.getProvider("deepseek")).toBeDefined();
      expect(runtime.getAvailableSnapshot()).toEqual([]);

      // Explicit catalog access still reloads the provider's lazy data on demand.
      const deepseekModels = runtime.getModels("deepseek");
      expect(deepseekModels.length).toBeGreaterThan(0);
      expect(deepseekModels.some((model) => model.id === "deepseek-v4-pro")).toBe(true);

      process.env.DEEPSEEK_API_KEY = "test-key";
      const configured = await ModelRuntime.create({ authPath, modelsPath: null, refreshOnCreate: true });
      const available = configured.getAvailableSnapshot();
      expect(available.some((model) => model.provider === "deepseek")).toBe(true);
      if (!process.env.OPENAI_API_KEY) {
        expect(available.some((model) => model.provider === "openai")).toBe(false);
      }
      expect(configured.getModels("openai").length).toBeGreaterThan(0);
    } finally {
      if (savedDeepseek === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = savedDeepseek;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
