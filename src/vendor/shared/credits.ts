// Display peg (#credits): $1.00 of credit is 10,000 credits (1 credit = 100
// micros = $0.0001). Packs grant 1:1 on $5/$10 ($5 -> $5.00 -> 50,000 credits,
// $10 -> $10.00 -> 100,000 credits) plus volume bonuses on $50/+5% and $250/+10%.
// Nothing is deducted at purchase. DISPLAY-ONLY: CREDITS_PER_USD never re-enters billing or cap
// comparisons — the ledger (users.credit_usd) and every burn stay in USD.
// Lives here in @freepi/shared so the server and clients share one definition.

export const CREDITS_PER_USD = 10_000;
/** Exact integer micros per 1 credit ($0.0001). Single source of truth for ledger math. */
export const MICROS_PER_CREDIT = 100n;

/** USD (decimal string or number) -> whole credits, for display only. */
export function usdToCredits(usd: string | number): number {
  return Math.round(Number(usd) * CREDITS_PER_USD);
}

/** Next UTC calendar-day boundary — `usage_daily.date` rolls over here. */
export function nextUtcMidnight(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
}

/**
 * Formats a refill instant in the user's local zone: "8:00 PM PDT".
 * `timeZone` is a test seam; omit it so Intl uses the host zone.
 */
export function formatRefillLocal(date: Date, timeZone?: string): string {
  const opts: Intl.DateTimeFormatOptions = {
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
    timeZoneName: "short",
  };
  if (timeZone) opts.timeZone = timeZone;
  return new Intl.DateTimeFormat("en-US", opts).format(date);
}

/**
 * Visible allowance counter (treatment). Credits, never dollars or request counts.
 * Signed-in: "12,400 credits left today · resets 8:00 PM PDT"
 * Guest (lifetime, no daily reset): "400 credits left · sign in for a daily allowance"
 */
export function formatVisibleAllowanceLine(input: {
  remaining: number;
  refillAt?: Date;
  guest?: boolean;
  timeZone?: string;
}): string {
  const left = input.remaining.toLocaleString("en-US");
  if (input.guest) return `${left} credits left · sign in for a daily allowance`;
  if (input.refillAt && !Number.isNaN(input.refillAt.getTime())) {
    return `${left} credits left today · resets ${formatRefillLocal(input.refillAt, input.timeZone)}`;
  }
  return `${left} credits left today`;
}

/** Footer status for the treatment counter. Purchased/bonus credits show as Premium credits. */
export function formatVisibleAllowanceStatus(input: {
  remaining: number;
  bonusCredits?: number;
  refillAt?: Date;
  guest?: boolean;
  timeZone?: string;
}): string {
  const left = input.remaining.toLocaleString("en-US");
  const base =
    typeof input.bonusCredits === "number" && input.bonusCredits > 0
      ? `${left} free credits, ${input.bonusCredits.toLocaleString("en-US")} Premium credits`
      : `${left} free credits`;
  if (input.guest) return base;
  if (input.refillAt && !Number.isNaN(input.refillAt.getTime())) {
    return `${base} · Free credits reset at ${formatRefillLocal(input.refillAt, input.timeZone)}`;
  }
  return base;
}

/** ~10% wall warning. Includes local reset time when known. Guests have no daily reset. */
export function formatLowAllowanceWarning(input: {
  remaining: number;
  refillAt?: Date;
  guest?: boolean;
  timeZone?: string;
  suffix?: string;
}): string {
  const left = input.remaining.toLocaleString("en-US");
  if (input.guest) return `Low on credits: ${left} left${input.suffix ?? ""}`;
  const reset =
    input.refillAt && !Number.isNaN(input.refillAt.getTime())
      ? ` · resets ${formatRefillLocal(input.refillAt, input.timeZone)}`
      : "";
  return `Low on credits: ${left} left today${reset}${input.suffix ?? ""}`;
}

/**
 * Formats a refill instant the way the meter prints it: "8:00 PM ET".
 * Uses America/New_York so DST (EDT vs EST) is automatic; the label stays "ET".
 */
export function formatRefillEt(date: Date, timeZone = "America/New_York"): string {
  const formatted = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  }).format(date);
  return `${formatted} ET`;
}

/** Shown when the free allowance is gone and the user keeps working on spare capacity (footer widget, /usage). Never names a supplier. */
export const SLOW_LANE_NOTICE =
  "You're out of free credits for today. You can keep working on our spare capacity while it lasts, or add credits at freepi.ai/buy to keep going at full speed.";
/** Short footer label for the same state. */
export const SLOW_LANE_METER_LINE = "running on spare capacity";

/** User-facing labels for quota/rate limit codes. Plain wording only. */
export const LIMIT_NOTICE_LABELS: Record<string, string> = {
  hourly_ceiling: "hourly limit",
  daily_cap: "daily limit",
  rolling_cap: "rolling limit",
  global_cap: "service daily limit",
  queue_wait: "queue wait",
  concurrent: "one request at a time",
  concurrent_session: "another session is active",
  guest_allowance: "guest trial",
};

export interface LimitNoticeFields {
  limit: string;
  retry_after_seconds?: number;
  clears_at?: string;
  remaining_credits_today: number;
  allowance_credits?: number;
  /** "slow" = rejected in the fallback (slow) lane; only set with limit hourly_ceiling. */
  lane?: "slow";
  /** The hourly request ceiling that applied, shown in the slow-lane line. */
  hourly_ceiling?: number;
}

/** Waits at or above this many seconds are shown as a clock time, not minutes. */
export const LIMIT_NOTICE_LOCAL_TIME_AFTER_SECONDS = 90 * 60;

/** Limits that clear at a calendar refill (UTC midnight → "resets 8:00 PM ET"). */
const REFILL_CLOCK_LIMITS = new Set(["daily_cap", "global_cap", "queue_wait"]);

/**
 * Plain limit line for the CLI and the 429 body. Walls with a next step are full
 * sentences ("You've used today's free credits. Credits refill in 45 min, or add
 * credits at freepi.ai/buy."); the other codes keep "label, back in N min, X credits
 * left today". The treatment copy adds the ET refill clock to the refill-clock limits.
 * When `localTime` is set and the wait is long, "at 8:00 PM" uses the local (or
 * supplied) timezone. Short waits stay in minutes.
 */
export function formatLimitNotice(
  fields: LimitNoticeFields,
  opts: { now?: Date; timeZone?: string; localTime?: boolean; copyStyle?: "control" | "treatment" } = {},
): string {
  const slow = fields.lane === "slow" && fields.limit === "hourly_ceiling" && fields.hourly_ceiling != null;
  const retry = fields.retry_after_seconds;
  // "in 12 min" or "at 8:00 PM"; undefined when no clock is known.
  let when: string | undefined;
  if (retry != null && retry > 0) {
    const clearsDate = fields.clears_at ? new Date(fields.clears_at) : undefined;
    const useClock =
      Boolean(opts.localTime) &&
      clearsDate !== undefined &&
      !Number.isNaN(clearsDate.getTime()) &&
      retry >= LIMIT_NOTICE_LOCAL_TIME_AFTER_SECONDS;
    when = useClock
      ? `at ${new Intl.DateTimeFormat("en-US", { timeZone: opts.timeZone, hour: "numeric", minute: "2-digit" }).format(clearsDate!)}`
      : `in ${Math.max(1, Math.ceil(retry / 60))} min`;
  }
  const resets = () => {
    if (opts.copyStyle !== "treatment" || !REFILL_CLOCK_LIMITS.has(fields.limit) || !fields.clears_at) return "";
    const clears = new Date(fields.clears_at);
    return Number.isNaN(clears.getTime()) ? "" : ` Resets ${formatRefillEt(clears)}.`;
  };
  const refillOrBuy = (lead: string) =>
    `${lead} ${when ? `Credits refill ${when}, or add credits at freepi.ai/buy.` : "Add credits at freepi.ai/buy."}${resets()}`;

  if (slow) {
    // No wait time on purpose (owner): spare capacity frees up unpredictably, so a clock would be a promise we cannot keep.
    return "Our spare capacity is busy right now. Try again in a little while, or add credits at freepi.ai/buy to keep going at full speed.";
  }
  switch (fields.limit) {
    case "guest_allowance":
      // Also sent when the shared or per-IP guest budget runs out while this guest still has trial credits.
      return fields.remaining_credits_today > 0 ? "Guest access is busy right now." : "Your guest trial is used up.";
    case "daily_cap":
      return refillOrBuy("You've used today's free credits.");
    case "rolling_cap":
      // Enforced on paid credit too, and the wait is old spend leaving the window: no refill.
      return `You've reached your usage limit for now.${when ? ` Back ${when}.` : ""}`;
    case "queue_wait":
      return `Freepi is busy right now. ${when ? `Try again ${when}, or add credits at freepi.ai/buy.` : "Try again soon, or add credits at freepi.ai/buy."}${resets()}`;
    case "global_cap":
      return `Freepi has reached its shared daily limit; this isn't your limit.${when ? ` Back ${when}.` : ""}${resets()}`;
  }
  const label = LIMIT_NOTICE_LABELS[fields.limit] ?? fields.limit.replace(/_/g, " ");
  const bits = [label];
  if (when) bits.push(`back ${when}`);
  bits.push(`${fields.remaining_credits_today.toLocaleString("en-US")} credits left today`);
  return bits.join(", ");
}
