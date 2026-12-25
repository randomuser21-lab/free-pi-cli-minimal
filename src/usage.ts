// /usage: local, read-only view of the caller's Freepi allowance and credits.
// Fetches GET /me/stats with the CLI's own JWT and formats a plain-text notice.
import { formatRefillEt, SLOW_LANE_NOTICE, usdToCredits } from "@freepi/shared/credits";
import { friendlyStatus, friendlyThrown } from "./friendly-error";
import { sanitizeText } from "./vendor/pi-ads/style";

interface UsageFetchOptions {
  baseUrl: string;
  /** Reads the current JWT from the CLI's credential store. May be async. */
  getToken: () => string | Promise<string>;
  fetchImpl?: typeof fetch;
}

interface UsageContext {
  ui: { notify(message: string, type?: "info" | "warning" | "error"): void };
}

export interface UsageStats {
  handle?: string | null;
  email?: string | null;
  guest?: boolean;
  tier?: string;
  remaining_credits_today?: number;
  allowance_credits?: number;
  refill_at?: string;
  lane?: string;
  spent_usd_today?: number;
  cap_usd_today?: number;
  credit_usd?: number;
  /** Older servers return credit_credits instead of credit_usd. */
  credit_credits?: number;
  bonus_credits?: number;
  bonus_wallet_credits?: number;
  credit_tiers?: boolean;
  premium_credits?: number;
  premium_bought_credits?: number;
  premium_gifted_credits?: number;
  premium_expiring_credits?: number;
  premium_expires_at?: string;
  regular_wallet_credits?: number;
  premium_get_line?: string;
  subscription?: {
    plan_id?: string;
    plan_name?: string;
    source?: string;
    period_end?: string;
    cancel_at_period_end?: boolean;
    ad_free?: boolean;
  } | null;
  prompt_tokens_today?: number;
  completion_tokens_today?: number;
  lifetime?: { prompt_tokens?: number; completion_tokens?: number };
}

const n = (value: number): string => value.toLocaleString("en-US");

const parseDate = (value: unknown): Date | undefined => {
  if (typeof value !== "string") return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date;
};

const refillLabel = (iso: unknown): string | undefined => {
  const date = parseDate(iso);
  return date ? formatRefillEt(date) : undefined;
};

const expiryDay = (iso: string): string =>
  new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "America/New_York" }).format(
    new Date(iso),
  );

/** Whole-percent share of today's free allowance spent (display only; never shows dollars). */
export function percentUsed(spentUsd: number, capUsd: number): number {
  if (!(capUsd > 0) || !Number.isFinite(spentUsd)) return 0;
  return Math.min(100, Math.max(0, Math.round((spentUsd / capUsd) * 100)));
}

function formatAccountLine(stats: UsageStats): string | undefined {
  if (stats.guest) return undefined;
  const rawHandle = typeof stats.handle === "string" ? sanitizeText(stats.handle).trim() : "";
  const handle = rawHandle ? (rawHandle.startsWith("@") ? rawHandle : `@${rawHandle}`) : "";
  const email = typeof stats.email === "string" ? sanitizeText(stats.email).trim() : "";
  if (handle && email) return `account: ${handle} (${email})`;
  if (handle) return `account: ${handle}`;
  if (email) return `account: ${email}`;
  return undefined;
}

function formatSubscriptionLine(sub: NonNullable<UsageStats["subscription"]>): string {
  const raw = typeof sub.period_end === "string" ? sanitizeText(sub.period_end) : "";
  const endDate = new Date(raw);
  const dateLabel = Number.isNaN(endDate.getTime())
    ? raw
    : endDate.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
  const verb = sub.source === "stripe_sub" && !sub.cancel_at_period_end ? "renews" : "ends";
  const adFree = sub.ad_free ?? (sub.plan_id === "pro" || sub.plan_id === "max");
  const details = adFree ? `ad-free, ${verb} ${dateLabel}` : `${verb} ${dateLabel}`;
  const planRaw = [sub.plan_name, sub.plan_id].find((x): x is string => typeof x === "string" && x.trim() !== "");
  const planName = sanitizeText(planRaw ?? "subscription");
  return `plan: ${planName} (${details})`;
}

function formatDailyLine(stats: UsageStats): string | undefined {
  const remaining = stats.remaining_credits_today;
  const allowance = stats.allowance_credits;
  const refill = refillLabel(stats.refill_at);
  if (typeof remaining === "number" && typeof allowance === "number") {
    return `credits: ${n(remaining)} / ${n(allowance)} left today${refill ? ` · refills ${refill}` : ""}`;
  }
  if (typeof remaining === "number") {
    return `credits: ${n(remaining)} left today${refill ? ` · refills ${refill}` : ""}`;
  }
  if (
    typeof stats.spent_usd_today === "number" &&
    typeof stats.cap_usd_today === "number" &&
    Number.isFinite(stats.cap_usd_today) &&
    stats.cap_usd_today > 0 &&
    Number.isFinite(stats.spent_usd_today)
  ) {
    return `today: ${percentUsed(stats.spent_usd_today, stats.cap_usd_today)}% of your free daily allowance used`;
  }
  return undefined;
}

function formatTieredPremiumLine(stats: UsageStats): string {
  const premium = stats.premium_credits ?? 0;
  const bought = stats.premium_bought_credits ?? 0;
  const gifted = stats.premium_gifted_credits ?? 0;
  const expiring = stats.premium_expiring_credits;
  const expiresAt = parseDate(stats.premium_expires_at);
  if (typeof expiring === "number" && expiring > 0 && expiresAt) {
    const when = expiryDay(stats.premium_expires_at!);
    return expiring >= premium
      ? `premium credits: ${n(premium)} (all expire ${when} at ${formatRefillEt(expiresAt)})`
      : `premium credits: ${n(premium)} (${n(expiring)} expire ${when})`;
  }
  return `premium credits: ${n(premium)} (bought ${n(bought)} · gifted ${n(gifted)})`;
}

export function formatUsage(stats: UsageStats): string {
  const lines: string[] = [];
  const account = formatAccountLine(stats);
  if (account) lines.push(account);
  if (typeof stats.tier === "string" && stats.tier) lines.push(`tier: ${sanitizeText(stats.tier)}`);
  if (stats.subscription) lines.push(formatSubscriptionLine(stats.subscription));

  const daily = formatDailyLine(stats);
  if (daily) lines.push(daily);

  const tiered = stats.credit_tiers === true && typeof stats.premium_credits === "number";
  if (tiered) {
    lines.push(formatTieredPremiumLine(stats));
    if (typeof stats.regular_wallet_credits === "number" && stats.regular_wallet_credits > 0) {
      lines.push(`referral credits: ${n(stats.regular_wallet_credits)}`);
    }
  }

  if (stats.lane === "fallback") lines.push(SLOW_LANE_NOTICE);

  if (tiered) {
    const getLine = typeof stats.premium_get_line === "string" ? sanitizeText(stats.premium_get_line) : "";
    lines.push(`Premium credits do not reset.${getLine ? ` ${getLine}` : ""}`);
  } else {
    const credit =
      typeof stats.credit_credits === "number"
        ? stats.credit_credits
        : typeof stats.credit_usd === "number"
          ? usdToCredits(stats.credit_usd)
          : undefined;
    if (typeof credit === "number") lines.push(`credit: ${n(credit)} credits remaining`);
    const bonus =
      typeof stats.bonus_wallet_credits === "number"
        ? stats.bonus_wallet_credits
        : typeof stats.bonus_credits === "number"
          ? stats.bonus_credits
          : undefined;
    if (typeof bonus === "number" && bonus > 0) lines.push(`bonus: ${n(bonus)} credits remaining`);
  }

  if (typeof stats.prompt_tokens_today === "number" && typeof stats.completion_tokens_today === "number") {
    lines.push(`today tokens: ${n(stats.prompt_tokens_today)} prompt / ${n(stats.completion_tokens_today)} completion`);
  }
  if (typeof stats.lifetime?.prompt_tokens === "number" && typeof stats.lifetime?.completion_tokens === "number") {
    lines.push(
      `lifetime: ${n(stats.lifetime.prompt_tokens)} prompt / ${n(stats.lifetime.completion_tokens)} completion tokens`,
    );
  }

  if (!tiered) lines.push("buy more credits: freepi.ai/buy");
  if (stats.guest) lines.push("guest trial: sign in (/login) for a free daily allowance");
  lines.push("see details at freepi.ai/dashboard");
  return lines.join("\n");
}

/** Fetches and formats /usage. Never throws. */
export async function fetchUsageText(
  opts: UsageFetchOptions,
): Promise<{ ok: true; text: string; stats: UsageStats } | { ok: false; text: string }> {
  try {
    const token = await opts.getToken();
    const doFetch = opts.fetchImpl ?? fetch;
    const res = await doFetch(new URL("/me/stats", opts.baseUrl), {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5_000),
      redirect: "error",
    });
    if (!res.ok) return { ok: false, text: friendlyStatus(res.status) };
    const stats = (await res.json()) as UsageStats;
    return { ok: true, text: formatUsage(stats), stats };
  } catch (err) {
    return { ok: false, text: friendlyThrown(err) };
  }
}

/** `/usage` handler: local notice, never throws. */
export async function showUsage(opts: UsageFetchOptions, ctx: UsageContext): Promise<void> {
  const result = await fetchUsageText(opts);
  ctx.ui.notify(result.text, result.ok ? "info" : "error");
}
