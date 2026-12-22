import { z } from "zod";

// ---- Auth: GitHub device flow ----

export const GithubDeviceResponseSchema = z.object({
  session_id: z.string(),
  user_code: z.string(),
  verification_uri: z.string(),
  interval: z.number(),
  /** Seconds until the GitHub device code expires. Optional so older servers still parse. */
  expires_in: z.number().optional(),
  /** GitHub's prefilled URL (or the server's synthesis). Optional so older servers still parse. */
  verification_uri_complete: z.string().optional(),
  /** CLI-only secret /auth/token wants echoed back (the session id alone appears in telemetry). Present only when the client opted in at start; absent on older servers. */
  poll_secret: z.string().optional(),
});
export type GithubDeviceResponse = z.infer<typeof GithubDeviceResponseSchema>;

export const AuthTokenPendingSchema = z.object({
  status: z.literal("pending"),
  /** Seconds to wait before the next poll. Present only when GitHub said slow_down. */
  retry_after: z.number().optional(),
  /** Web connect only, and only while sign-in experiments are on: the /connect page has loaded in a browser. */
  opened: z.boolean().optional(),
});
export const AuthTokenIssuedSchema = z.object({
  token: z.string(),
  /** Present only when this sign-in paid the one-time guest GitHub bonus. */
  guest_bonus_credits_granted: z.number().int().optional(),
});
export const AuthTokenConsentRequiredSchema = z.object({
  code: z.literal("consent_required"),
  message: z.string(),
});

export const AuthTokenResponseSchema = z.union([
  AuthTokenPendingSchema,
  AuthTokenIssuedSchema,
  AuthTokenConsentRequiredSchema,
]);
export type AuthTokenResponse = z.infer<typeof AuthTokenResponseSchema>;

// ---- POST /auth/connect/start (web "Connect this terminal" sign-in) ----

/** Sign-in experiment arms. Absent (old server, experiments off) means control for the CLI. */
export const SigninExperimentsSchema = z.object({
  signin_copy: z.enum(["control", "steps"]).optional(),
  signin_nudge: z.enum(["control", "help"]).optional(),
});
export type SigninExperiments = z.infer<typeof SigninExperimentsSchema>;

export const ConnectStartResponseSchema = z.object({
  session_id: z.string().uuid(),
  /** CLI-only secret that /auth/connect/poll requires together with session_id. */
  poll_secret: z.string(),
  /** High-entropy one-time secret; it is already inside connect_url. */
  token: z.string(),
  /** Short human code, shown in the terminal and on the web page (anti-phishing). */
  confirm_code: z.string(),
  connect_url: z.string(),
  expires_in: z.number(),
  interval: z.number(),
  experiments: SigninExperimentsSchema.optional(),
});
export type ConnectStartResponse = z.infer<typeof ConnectStartResponseSchema>;

// ---- POST /auth/guest ----

export const ExperimentVariantSchema = z.enum(["control", "treatment"]);
export type ExperimentVariant = z.infer<typeof ExperimentVariantSchema>;

export const ExperimentAssignmentSchema = z.object({
  guest_handoff: ExperimentVariantSchema.optional(),
  // retain.first_task: only present when the owner has switched the experiment on.
  first_task: ExperimentVariantSchema.optional(),
});
export type ExperimentAssignment = z.infer<typeof ExperimentAssignmentSchema>;

export const GuestStartResponseSchema = z.object({
  token: z.string(),
  guest: z.literal(true),
  allowance_usd: z.string(),
  remaining_usd: z.string(),
  experiments: ExperimentAssignmentSchema.optional(),
  /** Display token for the GitHub sign-in bonus offer. Absent when the offer is off. */
  claim_code: z.string().optional(),
  github_bonus_credits: z.number().int().optional(),
});
export type GuestStartResponse = z.infer<typeof GuestStartResponseSchema>;

export const FunnelEventNameSchema = z.enum([
  "device_code_shown",
  "browser_opened",
  "device_code_reminted",
  "device_code_expired",
  "device_poll_slow_down",
  // Web-connect steps reported by the CLI (see login_funnel.cli_events).
  "browser_open_failed",
  "nudge_shown",
  "device_key_pressed",
  "signin_exited",
]);
export type FunnelEventName = z.infer<typeof FunnelEventNameSchema>;

/** Signed-in refill / next-day card. Absent for guests (no bonus amounts). */
export const ReturnBonusSurfaceSchema = z.object({
  show_card: z.boolean(),
  /** Next-day "your credits are back" nudge (first billed UTC day is in the past). */
  credits_back: z.boolean(),
  day2_granted: z.boolean(),
  day7_granted: z.boolean(),
});
export type ReturnBonusSurface = z.infer<typeof ReturnBonusSurfaceSchema>;

/** Streaks (server-owned). `message` is a ready-to-print line, present only for eligible accounts. */
export const StreakSurfaceSchema = z.object({
  days: z.number().int(),
  next_milestone_day: z.number().int().nullable(),
  next_reward_credits: z.number().int().nullable(),
  eligible: z.boolean(),
  message: z.string().optional(),
  /** Current unlocked cosmetic milestone title (3d/7d/14d/30d). Absent below 3 days or when inert. */
  badge: z.string().optional(),
  /** Next cosmetic milestone title to unlock. Absent once the top tier is reached or when inert. */
  next_badge: z.string().optional(),
  /** Compact server-owned label for CLI footer/greeting when days >= 2 (e.g. "5d streak · Momentum"). */
  status_label: z.string().optional(),
});
export type StreakSurface = z.infer<typeof StreakSurfaceSchema>;

// ---- GET /me, GET /me/stats ----

export const AccountTierSchema = z.enum(["new", "young", "established"]);
export type AccountTier = z.infer<typeof AccountTierSchema>;

export const UsageLaneSchema = z.enum(["standard", "fallback", "wait"]);
export type UsageLane = z.infer<typeof UsageLaneSchema>;

/** An active earn reward (see the Earn reward docs). remaining_micros is an integer string; tokens_about is display-only. */
export const EarnRewardSurfaceSchema = z.object({
  label: z.string(),
  model_id: z.string(),
  model_name: z.string(),
  /** Absent for a token balance and for a pass that has not started. */
  ends_at: z.string().optional(),
  expires_at: z.string(),
  remaining_micros: z.string(),
  tokens_about: z.number().optional(),
});
export type EarnRewardSurface = z.infer<typeof EarnRewardSurfaceSchema>;

/** The slow tier as /me and /me/stats show it. `line` is server-owned text; older CLIs show it through `notice`. */
export const SlowTierSurfaceSchema = z.object({ until: z.string(), line: z.string() });
export type SlowTierSurface = z.infer<typeof SlowTierSurfaceSchema>;

export const SubscriptionSurfaceSchema = z.object({
  plan_id: z.enum(["verified", "mini", "pro", "max"]),
  plan_name: z.string(),
  source: z.enum(["stripe_sub", "prepaid_pass", "admin_comp"]),
  period_end: z.string(),
  cancel_at_period_end: z.boolean(),
  has_portal: z.boolean(),
  /** True for Pro and Max; false for Mini ($5 still shows ads). Optional for older server compatibility. */
  ad_free: z.boolean().optional(),
});
export type SubscriptionSurface = z.infer<typeof SubscriptionSurfaceSchema>;

export const MeResponseSchema = z.object({
  user_id: z.string(),
  handle: z.string(),
  /** Signed-in account's verified email when present on a user's own session token. Absent on old servers, guests, or delegated tokens. */
  email: z.string().nullable().optional(),
  remaining_usd_today: z.number(),
  cap_usd_today: z.number(),
  tier: AccountTierSchema,
  /** Purchased-usage balance in USD (display-only). Additive; old CLIs ignore it. */
  credit_usd: z.number(),
  /** Consent version the user last accepted; the CLI re-prompts when it differs from its own. Absent on old servers. */
  consent_version: z.string().nullable().optional(),
  /** True for an account on the owner list (ABUSE_EXEMPT_GITHUB_IDS): the CLI then offers /gift. Server-decided; absent for everyone else. */
  owner_unlimited: z.boolean().optional(),
  /** Server-owned plain-text line for the meter widget; present only when free budget AND credit are both exhausted. Rendered as text, never interpreted. */
  notice: z.string().optional(),
  /** A fresh short-lived buy-page URL (what the /buy-credits tool opens). Never cache it. */
  buy_url: z.string().optional(),
  /** Phase 0 credits: optional so older CLIs ignore them. Same values as /me/stats. */
  allowance_credits: z.number().optional(),
  remaining_credits_today: z.number().optional(),
  refill_at: z.string().optional(),
  lane: UsageLaneSchema.optional(),
  bonus_credits: z.number().optional(),
  /** Remaining promotional wallet (return bonuses + referral one-shots). Older CLIs ignore it. */
  bonus_wallet_credits: z.number().optional(),
  /** Credit tiers: premium credits = bought + gifted (never reset). Display-only; absent on old servers. */
  premium_credits: z.number().optional(),
  premium_bought_credits: z.number().optional(),
  premium_gifted_credits: z.number().optional(),
  /** Part of the premium credits that expires, and when the soonest of it does. Absent when nothing expires. */
  premium_expiring_credits: z.number().optional(),
  /** Unspent regular wallet credit (referral rewards). Counted with credits when credit tiers are on. */
  regular_wallet_credits: z.number().optional(),
  premium_expires_at: z.string().optional(),
  /** Credit tiers flag is on: show credits and premium credits. Absent otherwise (older servers, flag off). */
  credit_tiers: z.boolean().optional(),
  /** Server-owned one-line text on how to get premium credits (Earn and/or Buy). */
  premium_get_line: z.string().optional(),
  /** Treatment wall line, e.g. "use your bonus — 2,000 credits left". */
  use_bonus: z.string().optional(),
  /** True when this JWT is a guest trial (provider=guest). Older CLIs ignore it. */
  guest: z.boolean().optional(),
  /** Server asks the CLI to start GitHub device flow (first task done or allowance gone). */
  guest_prompt_login: z.boolean().optional(),
  /** Guest-only. Whole remaining requests before the lifetime wall (headroom units). */
  guest_requests_remaining: z.number().int().optional(),
  /** Guest-only. True when remaining requests are in (0, 3]. */
  guest_near_wall: z.boolean().optional(),
  /** Sticky A/B assignments for this account. Older CLIs ignore it. */
  experiments: ExperimentAssignmentSchema.optional(),
  /** Signed-in only. Guests never receive this object (bonus amounts stay off their path). */
  return_bonus: ReturnBonusSurfaceSchema.optional(),
  /** Signed-in only, absent when STREAKS_ENABLED=off. Older CLIs ignore it. */
  streak: StreakSurfaceSchema.optional(),
  /**
   * visible_allowance experiment: true = show the remaining-credits counter
   * at startup, /model, and the status line. Optional so older CLIs ignore it.
   */
  visible_allowance: z.boolean().optional(),
  /** Choice-prompts A/B arm (CHOICE_PROMPTS_TREATMENT_PCT). Guests, kill switches, and CHOICE_PROMPTS_RETIRED report control. */
  choice_prompts_arm: z.enum(["control", "treatment"]).optional(),
  /** Soonest-ending active earn reward, or null. Absent on old servers. */
  earn_reward: EarnRewardSurfaceSchema.nullable().optional(),
  /** Time-limited perks the account holds (spend grants), e.g. a model that is free until `ends_at`. Absent when none. */
  active_perks: z.array(z.object({ kind: z.string(), models: z.array(z.string()), ends_at: z.string() })).optional(),
  /** Slow tier (SLOW_TIER=on), present only while the account is in it: the end date and the one-line explanation, which is also `notice`. */
  slow_tier: SlowTierSurfaceSchema.optional(),
  /** Active subscription plan (Mini/Pro/Max), present only when an active non-revoked period covers now. */
  subscription: SubscriptionSurfaceSchema.optional(),
});
export type MeResponse = z.infer<typeof MeResponseSchema>;

// ---- Ads ----

export const AdSlotSchema = z.enum(["banner", "inline"]);
export type AdSlot = z.infer<typeof AdSlotSchema>;

export const AdCreativeSchema = z.object({
  headline: z.string(),
  body: z.string(),
  cta: z.string(),
  accent: z.string(),
});
export type AdCreative = z.infer<typeof AdCreativeSchema>;

// /ads/next response creative only. Stored (own/admin/hive) creatives stay text-only; the image
// urls are Gravity's and are sent to desktop/web clients only.
export const AdNextCreativeSchema = AdCreativeSchema.extend({
  icon_url: z.string().optional(),
  image_url: z.string().optional(),
  brand_name: z.string().optional(),
});
export type AdNextCreative = z.infer<typeof AdNextCreativeSchema>;

// 200 response body; a 204 (no active ad) carries no body.
export const AdNextResponseSchema = z.object({
  ad_id: z.string(),
  click_token: z.string(),
  creative: AdNextCreativeSchema,
  click_url: z.string(),
  // Who supplied the ad. Optional so older servers still parse. Gravity's
  // guidelines forbid any other ad on screen beside a Gravity ad, so the
  // client hides our own ads while one is showing.
  source: z.enum(["gravity", "own"]).optional(),
  // Gravity's impression pixel (source "gravity" only). The client fires it
  // from the user's machine when the ad is actually shown, then reports
  // imp_fired (informational: the server never fires the pixel).
  imp_url: z.string().optional(),
});
export type AdNextResponse = z.infer<typeof AdNextResponseSchema>;

// Request header carrying the client's Gravity context (gravityContext() from
// @gravity-ai/api: pixel session/visitor ids + device signals), base64url JSON.
export const GRAVITY_CONTEXT_HEADER = "x-gravity-context";
/** Completion header: the click_token of the ad the client just rendered; the server records that impression first (#1931). */
export const AD_TOKEN_HEADER = "x-freepi-ad-token";
export const GRAVITY_CONTEXT_MAX_BYTES = 8192;

// Request header carrying the session's latest user message and latest assistant reply (text only, <= 1000 chars each),
// base64url JSON {"user"?: string, "assistant"?: string}. Sent on /ads/next only, and only after the user accepted consent.
export const AD_CONTEXT_HEADER = "x-ad-context";
export const AD_CONTEXT_MAX_CHARS = 1000;
// Value of x-ad-context meaning "this user opted out of conversation text for ads" (FREEPI_NO_GRAVITY_PIXEL=1 or no current
// consent). The CLI sends it on /ads/next and on every completion. The server then keeps no copy of the conversation and sends
// Gravity only the generic placeholder message.
export const AD_CONTEXT_OPT_OUT = "none";

// ---- GET /client-version ----

export const ClientVersionResponseSchema = z.object({
  min: z.string(),
  latest: z.string(),
  // Trial display (optional): the active model name the CLI shows, and a
  // one-line notice printed at startup (e.g. a data-handling disclosure during
  // a free-model trial). Both server-driven + env-controlled so enabling a
  // trial is a pure box-env toggle — no CLI release. Unset preserves today.
  model: z.string().optional(),
  // The catalog default's model id (`model` above is display text). Present whenever the catalog has a default.
  default_model: z.string().optional(),
  notice: z.string().optional(),
  // The selectable model catalog. Each entry's `id` is what the CLI sends
  // as the request model (the server resolves it against model_catalog); `name`
  // is the picker label. Optional so a plain response still parses — the CLI
  // falls back to the single `model` field.
  models: z
    .array(
      z.object({
        id: z.string(),
        name: z.string(),
        section: z.string().optional(),
        tier: z.enum(["regular", "premium"]).optional(),
        // Premium rows only: billed whole credits per million input / output tokens (the CLI's big-turn warning).
        input_credits_per_mtok: z.number().int().nonnegative().optional(),
        output_credits_per_mtok: z.number().int().nonnegative().optional(),
        // Structured cost fields for FreePi Desktop (same computation as `name`). The server sends the first four on every row;
        // they stay optional so an older server or a bare fixture still parses with this schema.
        display_name: z.string().optional(),
        free: z.boolean().optional(),
        // Picker access label: free_unlimited (free right now or a promo), free (uses the daily free allowance), premium_only. Absent on an older server.
        access: z.enum(["free_unlimited", "free", "premium_only"]).optional(),
        usage_x: z.string().nullable().optional(),
        note: z.string().nullable().optional(),
        // Sent as true only, on a model that is listed but refuses every request.
        unavailable: z.boolean().optional(),
        // Cached, non-blocking route health. false = no healthy Particle/Surplus route right now. Absent = unknown.
        healthy: z.boolean().optional(),
        // True when the model accepts direct image inputs in /v1/chat/completions (otherwise the CLI uses look_at_image).
        vision: z.boolean().optional(),
        // Optional model checkpoint / snapshot label (e.g. "1214"). Absent when unknown or omitted.
        checkpoint: z.string().optional(),
        // Only OpenRouter-routed rows; lets the website look up public model stats.
        stats_id: z.string().optional(),
        // Prompt cache on the model's normal route, in seconds (docs/prompt-cache-metadata.md). Absent = unknown; no `short` = lifetime unknown.
        prompt_cache: z
          .object({
            supported: z.boolean(),
            short: z.number().int().positive().optional(),
            long: z.number().int().positive().optional(),
            supports_long_retention: z.boolean().optional(),
            refreshes_on_hit: z.boolean().nullable().optional(),
          })
          .optional(),
      }),
    )
    .optional(),
  // Sticky A/B assignments (optional: old servers omit it). Values are
  // passthrough so each experiment can carry extra knobs; recent_hours (resume_on_launch only) is declared.
  experiments: z
    .record(
      z.string(),
      z.object({ variant: z.enum(["control", "treatment"]), recent_hours: z.number().optional() }).passthrough(),
    )
    .optional(),
  // FreePi Desktop / web app gates, independent of min/latest above. Always sent today; optional so an older server still parses.
  min_desktop_version: z.string().optional(),
  latest_desktop_version: z.string().optional(),
  min_web_version: z.string().optional(),
  latest_web_version: z.string().optional(),
  min_dsh_plugin_version: z.string().optional(),
  latest_dsh_plugin_version: z.string().optional(),
  // Only when DESKTOP_DOWNLOAD_URL is configured.
  desktop_download_url: z.string().optional(),
});
export type ClientVersionResponse = z.infer<typeof ClientVersionResponseSchema>;

// ---- POST /session/reset (0.2.6: /close-other-session) ----

export const SessionResetResponseSchema = z.object({
  // true = a stuck lease was cleared; false = nothing was held (already free).
  released: z.boolean(),
});
export type SessionResetResponse = z.infer<typeof SessionResetResponseSchema>;

export { parseReferralCode, REFERRAL_CODE_MAX, REFERRAL_CODE_PATTERN } from "./referral-code";
// Re-exported here (not from index.ts) so the public-CLI mirror's held-back
// index.ts does not need a review. Same pattern as the sign-up tracking and referral fields.
export {
  ASKED_SIGNUP_SRCS,
  parseSignupSrc,
  SIGNUP_SRC_MAX,
  SIGNUP_SRC_PATTERN,
  SIGNUP_SRC_YEAR_RECAP,
} from "./signup-src";
