import { describe, expect, test } from "bun:test";
import { createFreePiCommandsExtension } from "../src/commands";
import { fetchUsageText, formatUsage, percentUsed, showUsage, type UsageStats } from "../src/usage";

const STATS: UsageStats = {
  handle: "octocat",
  tier: "young",
  remaining_credits_today: 12_400,
  allowance_credits: 15_000,
  refill_at: "2026-10-15T00:00:00.000Z",
  lane: "standard",
  credit_usd: 0,
  prompt_tokens_today: 120,
  completion_tokens_today: 60,
  lifetime: { prompt_tokens: 900, completion_tokens: 400 },
};

describe("/usage command", () => {
  test("is registered by the commands extension and reports the allowance and credits", async () => {
    const commands = new Map<string, { description?: string; handler: (args: string, ctx: unknown) => unknown }>();
    const ext = createFreePiCommandsExtension({
      baseUrl: "https://api.test",
      getToken: () => "jwt-abc",
      fetchImpl: (async (url: URL | string, init?: RequestInit) => {
        expect(url.toString()).toBe("https://api.test/me/stats");
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer jwt-abc");
        return Response.json({ ...STATS, email: "octocat@example.com" });
      }) as unknown as typeof fetch,
    });
    (ext as unknown as { factory: (pi: unknown) => void }).factory({
      on: () => {},
      registerCommand: (
        name: string,
        command: { description?: string; handler: (args: string, ctx: unknown) => unknown },
      ) => commands.set(name, command),
      registerMcpServer: () => {},
      getMcpServers: () => [],
    });
    expect(commands.get("usage")).toBeDefined();
    expect(commands.get("usage")!.description).toContain("allowance and credits");

    const notes: Array<{ msg: string; type?: string }> = [];
    await commands.get("usage")!.handler("", {
      ui: { notify: (msg: string, type?: string) => notes.push({ msg, type }) },
    });
    expect(notes).toHaveLength(1);
    expect(notes[0]!.type).toBe("info");
    expect(notes[0]!.msg).toContain("account: @octocat (octocat@example.com)");
    expect(notes[0]!.msg).toContain("tier: young");
    expect(notes[0]!.msg).toContain("credits: 12,400 / 15,000 left today · refills 8:00 PM ET");
    expect(notes[0]!.msg).toContain("credit: 0 credits remaining");
    expect(notes[0]!.msg).toContain("today tokens: 120 prompt / 60 completion");
    expect(notes[0]!.msg).toContain("buy more credits: freepi.ai/buy");
    expect(notes[0]!.msg).toContain("see details at freepi.ai/dashboard");
  });

  test("formats credit tiers and premium expiry without a separate credit line", () => {
    const tiered: UsageStats = {
      ...STATS,
      credit_tiers: true,
      premium_credits: 58_000,
      premium_bought_credits: 50_000,
      premium_gifted_credits: 8_000,
      premium_get_line: "Buy at freepi.ai/buy",
    };
    expect(formatUsage(tiered).split("\n")).toEqual([
      "account: @octocat",
      "tier: young",
      "credits: 12,400 / 15,000 left today · refills 8:00 PM ET",
      "premium credits: 58,000 (bought 50,000 · gifted 8,000)",
      "Premium credits do not reset. Buy at freepi.ai/buy",
      "today tokens: 120 prompt / 60 completion",
      "lifetime: 900 prompt / 400 completion tokens",
      "see details at freepi.ai/dashboard",
    ]);
    const expiring = formatUsage({
      ...tiered,
      premium_credits: 25_000,
      premium_bought_credits: 5_000,
      premium_gifted_credits: 20_000,
      premium_expiring_credits: 20_000,
      premium_expires_at: "2026-11-17T04:00:00Z",
    });
    expect(expiring).toContain("premium credits: 25,000 (20,000 expire Nov 16)");
    const all = formatUsage({
      ...tiered,
      premium_credits: 20_000,
      premium_expiring_credits: 20_000,
      premium_expires_at: "2026-11-17T04:00:00Z",
    });
    expect(all).toContain("premium credits: 20,000 (all expire Nov 16 at 11:00 PM ET)");
  });

  test("keeps referral credit, fallback notice, guest copy and legacy credit fields", () => {
    const lines = formatUsage({
      ...STATS,
      remaining_credits_today: 0,
      credit_tiers: true,
      premium_credits: 0,
      premium_bought_credits: 0,
      premium_gifted_credits: 0,
      regular_wallet_credits: 5_000,
    }).split("\n");
    expect(lines).toContain("referral credits: 5,000");

    const fallback = formatUsage({ ...STATS, lane: "fallback" });
    expect(fallback).toContain(
      "You're out of free credits for today. You can keep working on our spare capacity while it lasts, or add credits at freepi.ai/buy to keep going at full speed.",
    );

    const guest = formatUsage({ ...STATS, guest: true, handle: "guest", credit_credits: 500, bonus_credits: 1000 });
    expect(guest).not.toContain("account:");
    expect(guest).toContain("credit: 500 credits remaining");
    expect(guest).toContain("bonus: 1,000 credits remaining");
    expect(guest).toContain("guest trial: sign in (/login) for a free daily allowance");

    const legacy = formatUsage({ spent_usd_today: 2.5, cap_usd_today: 10 });
    expect(legacy).toContain("today: 25% of your free daily allowance used");
    expect(legacy).not.toContain("$");
    expect(percentUsed(2.5, 10)).toBe(25);
    expect(percentUsed(1, 0)).toBe(0);
    expect(percentUsed(Number.NaN, 10)).toBe(0);
  });

  test("friendly status and network errors become error notices, never throws", async () => {
    const notes: Array<{ msg: string; type?: string }> = [];
    const ctx = { ui: { notify: (msg: string, type?: string) => notes.push({ msg, type }) } };
    await showUsage(
      {
        baseUrl: "https://api.test",
        getToken: () => "jwt",
        fetchImpl: (async () => new Response("unauthorized", { status: 401 })) as unknown as typeof fetch,
      },
      ctx,
    );
    expect(notes[0]).toEqual({ msg: "Your Freepi sign-in has expired. Run /login.", type: "error" });

    const failed = await fetchUsageText({
      baseUrl: "https://api.test",
      getToken: () => "jwt",
      fetchImpl: (async () => {
        throw new TypeError("fetch failed");
      }) as unknown as typeof fetch,
    });
    expect(failed).toEqual({ ok: false, text: "Couldn't reach Freepi — check your connection." });
  });
});
