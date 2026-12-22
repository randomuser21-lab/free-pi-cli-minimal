import { describe, expect, test } from "bun:test";
import { createBigTurnGuard, SEND } from "../src/big-turn";
import type { CatalogModel } from "../src/provider";
import { createSavedCreditsGuard, USE_THEM } from "../src/saved-credits";
import { createSharedMeFetcher, SHARED_ME_TTL_MS, withTimeout } from "../src/shared-me";

describe("shared /me fetcher for the credit guards", () => {
  test("shares one fetch within 2 s for the same token and refreshes after the TTL or token change", async () => {
    let token = "a";
    let now = 10_000;
    let calls = 0;
    const get = createSharedMeFetcher({
      getToken: () => token,
      fetch: async (t) => {
        calls++;
        return { value: `${t}:${calls}` };
      },
      now: () => now,
    });
    expect(SHARED_ME_TTL_MS).toBe(2_000);
    const first = await get();
    expect(await get()).toBe(first);
    expect(calls).toBe(1);
    now += 1_999;
    expect(await get()).toBe(first);
    expect(calls).toBe(1);
    now += 1;
    expect(await get()).toEqual({ value: "a:2" });
    expect(calls).toBe(2);
    token = "b";
    expect(await get()).toEqual({ value: "b:3" });
    expect(calls).toBe(3);
  });

  test("a failed fetch resolves undefined and is not cached until the TTL", async () => {
    let calls = 0;
    const get = createSharedMeFetcher<{ value: string } | undefined>({
      getToken: () => "a",
      fetch: async () => {
        calls++;
        if (calls === 1) throw new Error("down");
        return { value: "ok" };
      },
    });
    expect(await get()).toBeUndefined();
    expect(await get()).toEqual({ value: "ok" });
    expect(calls).toBe(2);
  });

  test("withTimeout bounds a hung fetch and clears its timer when the fetch wins", async () => {
    let release!: () => void;
    const hung = new Promise<undefined>((resolve) => (release = () => resolve({ value: 1 } as never)));
    expect(await withTimeout(hung, 10)).toBeUndefined();
    release();
    expect(await withTimeout(Promise.resolve({ value: 2 }), 100)).toEqual({ value: 2 });
  });

  test("a premium message asks both guards with only one /me fetch", async () => {
    const models: CatalogModel[] = [
      {
        id: "astra",
        name: "Astra",
        display_name: "Astra",
        access: "premium_only",
        tier: "premium",
        input_credits_per_mtok: 100_000,
        output_credits_per_mtok: 100_000,
      },
    ];
    let calls = 0;
    const shared = createSharedMeFetcher({
      getToken: () => "jwt",
      fetch: async () => {
        calls++;
        return { premium_credits: 5_000, remaining_credits_today: 0, bonus_credits: 1_000 };
      },
    });
    const saved = createSavedCreditsGuard({
      providerName: "free-pi",
      models: () => models,
      getBalances: () => withTimeout(shared(), 3_000),
      readMode: () => "ask",
      setAuto: () => true,
    });
    const big = createBigTurnGuard({
      providerName: "free-pi",
      models: () => models,
      getBalance: async () => (await withTimeout(shared(), 5_000))?.premium_credits,
    });
    const model = { provider: "free-pi", id: "astra" };
    expect(await saved.check({ model, select: async () => USE_THEM })).toEqual({ decision: "send" });
    expect(
      await big.check({
        model,
        sessionId: "s",
        inputTokens: 30_000,
        select: async () => SEND,
      }),
    ).toBe("send");
    expect(calls).toBe(1);
  });
});
