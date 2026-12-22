export const ERROR_CODES = [
  "daily_cap",
  // The request was refused for now: wait until Retry-After, then retry.
  "queue_wait",
  // The per-user ROLLING 5h spend cap (supplements daily_cap above).
  "rolling_cap",
  "concurrent",
  "concurrent_session",
  "context_ceiling",
  "upstream_error",
  "global_cap",
  "consent_required",
  "upgrade_required",
  // Too many requests started in the last hour.
  "hourly_ceiling",
  // The account is under review.
  "account_review",
  // Show the server-provided message; it carries the recovery action.
  "ads_required",
  // Guest trial allowance / global guest budget / per-IP guest cap exhausted.
  // Completions only; signed-in GitHub users never see this code.
  "guest_allowance",
  // Guest mode is off (GUEST_ENABLED=false) but this account is a guest: sign in.
  "guest_unavailable",
  // Guests may not use paid server tools (web search, docs lookup).
  "guest_login_required",
  // Legal block: the request IP resolves to an embargoed country (SANCTIONED_COUNTRIES).
  "region_unavailable",
  // Region-limited account with no purchased credit asked for a model pricier than the default.
  "model_requires_credits",
  // The free allowance does not cover this premium model right now.
  "premium_allowance",
  // The requested model could not serve the request right now.
  "model_at_capacity",
  // The prompt is too large for the fallback model.
  "context_too_long_for_fallback",
  // The prompt is too large; /compact or /new is the fix.
  "context_too_long",
  // Earn: a reward-only model was requested with no active reward for it.
  "reward_required",
  // First-prompt guard: a guest or unverified account sent a latest user message over
  // FIRST_PROMPT_MAX_TOKENS on one of its first requests.
  "first_prompt_too_long",
  // Codes the server sends outside the plan's limit vocabulary above (sign-in, request validation, auth,
  // completions).
  "bad_request",
  "payload_too_large",
  "rate_limited",
  "unauthorized",
  // POST /auth/connect/poll: the sign-in was cancelled in the browser, or ran out of time.
  "denied",
  "expired",
  // Daily limit of new accounts reached (POST /auth/token).
  "account_ceiling",
  // GitHub device-code terminal responses that the bar distinguishes (CLI still keys expiry off message).
  "access_denied",
  "expired_token",
  // The website-side approval failed; the bar opts into this terminal poll result.
  "failed",
  // A different account still has a live bar lease on this install.
  "install_in_use",
  // GitHub sign-in is not configured on this server.
  "misconfigured",
  // The request IP is on the block list.
  "ip_blocked",
  "request_aborted",
  // A premium-model request with no purchased credit left.
  "insufficient_credits",
  "upstream_rate_limited",
  // An unknown session, token, user or record. Always 404.
  "not_found",
  // A one-time sign-in or approval that was already completed. Always 409.
  "already_used",
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export function assertExhaustiveErrorCode(code: never): never {
  throw new Error(`unhandled error code: ${String(code)}`);
}
