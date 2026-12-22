import { describe, expect, test } from "bun:test";
import { checkClientVersion } from "../src/update-check";
import { ClientVersionResponseSchema } from "../src/vendor/shared/api";

function fakeFetch(handler: () => Response | Promise<Response>): typeof fetch {
  return (async () => handler()) as unknown as typeof fetch;
}

describe("checkClientVersion", () => {
  test("block: cli version below min", async () => {
    const fetchImpl = fakeFetch(() => Response.json({ min: "0.2.0", latest: "0.3.0" }));
    // The block carries `min` and `latest`, so the update
    // message downstream can name the running and required versions.
    expect(await checkClientVersion("https://api.test", "0.1.0", fetchImpl)).toEqual({
      action: "block",
      latest: "0.3.0",
      min: "0.2.0",
    });
  });

  test("notice: cli version between min and latest", async () => {
    const fetchImpl = fakeFetch(() => Response.json({ min: "0.1.0", latest: "0.3.0" }));
    expect(await checkClientVersion("https://api.test", "0.2.0", fetchImpl)).toEqual({
      action: "notice",
      latest: "0.3.0",
    });
  });

  test("ok: cli version at or above latest", async () => {
    const fetchImpl = fakeFetch(() => Response.json({ min: "0.1.0", latest: "0.3.0" }));
    expect(await checkClientVersion("https://api.test", "0.3.0", fetchImpl)).toEqual({ action: "ok" });
  });
});

describe("checkClientVersion failures", () => {
  test("network error, non-200 and malformed body are flagged failed, never thrown", async () => {
    const boom = (async () => {
      throw new Error("down");
    }) as unknown as typeof fetch;
    expect(await checkClientVersion("https://api.test", "0.1.0", boom)).toEqual({ action: "ok", failed: true });
    expect(
      await checkClientVersion(
        "https://api.test",
        "0.1.0",
        fakeFetch(() => new Response("x", { status: 503 })),
      ),
    ).toEqual({ action: "ok", failed: true });
    expect(
      await checkClientVersion(
        "https://api.test",
        "0.1.0",
        fakeFetch(() => Response.json({ nope: 1 })),
      ),
    ).toEqual({ action: "ok", failed: true });
    // JSON.parse turns 1e999 into Infinity; malformed experiments are dropped, the version gate still runs.
    const infiniteExperiment = new Response(
      '{"min":"0.1.0","latest":"0.3.0","experiments":{"x":{"variant":"treatment","recent_hours":1e999}}}',
    );
    expect(
      await checkClientVersion(
        "https://api.test",
        "0.1.0",
        fakeFetch(() => infiniteExperiment),
      ),
    ).toEqual({ action: "notice", latest: "0.3.0" });
  });

  test("manual parser matches the zod schema on full model catalogs and rejects the same bad fields", async () => {
    const payload = {
      min: "0.1.0",
      latest: "0.3.0",
      model: "Default",
      default_model: "default-id",
      notice: "hello",
      models: [
        {
          id: "m1",
          name: "Model 1",
          section: "main",
          tier: "premium",
          input_credits_per_mtok: 100,
          output_credits_per_mtok: 0,
          display_name: "M1",
          free: false,
          access: "free_unlimited",
          usage_x: "0.5",
          note: null,
          unavailable: false,
          healthy: true,
          vision: true,
          checkpoint: "1214",
          stats_id: "stats-1",
          prompt_cache: {
            supported: true,
            short: 300,
            long: 3600,
            supports_long_retention: true,
            refreshes_on_hit: null,
          },
        },
      ],
      experiments: { resume_on_launch: { variant: "treatment", recent_hours: 12, extra: "kept" } },
      min_desktop_version: "1.0.0",
      latest_web_version: "2.0.0",
      desktop_download_url: "https://example.test/app",
      unknown_top_level: { ignored: true },
    };
    const zod = ClientVersionResponseSchema.safeParse(payload);
    expect(zod.success).toBe(true);
    if (!zod.success) return;
    const expected = {
      action: "block" as const,
      latest: zod.data.latest,
      min: zod.data.min,
      ...(zod.data.model !== undefined ? { model: zod.data.model } : {}),
      ...(zod.data.models !== undefined ? { models: zod.data.models } : {}),
      ...(zod.data.notice !== undefined ? { notice: zod.data.notice } : {}),
      ...(zod.data.experiments !== undefined ? { experiments: zod.data.experiments } : {}),
    };
    expect(
      await checkClientVersion(
        "https://api.test",
        "0.0.1",
        fakeFetch(() => Response.json(payload)),
      ),
    ).toEqual(expected);

    const invalidPayloads: Array<{ bad: unknown; dropped: "models" | "experiments" }> = [
      {
        bad: {
          ...payload,
          models: [{ id: "m1", name: "M1", prompt_cache: { supported: true, short: 0 } }],
        },
        dropped: "models",
      },
      {
        bad: { ...payload, models: [{ id: "m1", name: "M1", access: "other" }] },
        dropped: "models",
      },
      {
        bad: { ...payload, experiments: { x: { variant: "treatment", recent_hours: "12" } } },
        dropped: "experiments",
      },
    ];
    for (const { bad, dropped } of invalidPayloads) {
      expect(ClientVersionResponseSchema.safeParse(bad).success).toBe(false);
      const result = await checkClientVersion(
        "https://api.test",
        "0.3.0",
        fakeFetch(() => Response.json(bad)),
      );
      // Malformed optional catalogs/experiments are dropped without disabling the required-version gate.
      expect(result.action).toBe("ok");
      expect(result.failed).toBeUndefined();
      expect(result.models).toEqual(dropped === "models" ? undefined : zod.data.models);
      expect(result.experiments).toEqual(dropped === "experiments" ? undefined : zod.data.experiments);
    }
  });

  test("a hung server times out (short injected timeout)", async () => {
    const hang = ((_u: unknown, init: RequestInit) =>
      new Promise((_r, rej) =>
        init.signal!.addEventListener("abort", () => rej(new Error("aborted"))),
      )) as unknown as typeof fetch;
    expect(await checkClientVersion("https://api.test", "0.1.0", hang, null, 20)).toEqual({
      action: "ok",
      failed: true,
    });
  });
});
