// Campaign/channel attribution for first-time signups. Compatible with
// the sign-up tracking work (`command_used` / `signup_src`) and the referral work:
// the landing page carries `?src=<channel>`; the CLI forwards it as `--src`
// (or FREEPI_SRC) on the guest start and later GitHub consent. Stored
// first-touch — never overwritten on later logins.

/** Max length of a signup_src value (column, query param, and CLI flag). */
export const SIGNUP_SRC_MAX = 64;

/**
 * Allowed signup_src values: start with alphanumeric, then alphanumeric,
 * underscore, or hyphen. Rejects spaces, slashes, and URLs so a pasted
 * tracking string cannot bloat the users table.
 */
export const SIGNUP_SRC_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

/** Returns a sanitized src, or undefined when the input is missing/invalid. */
export function parseSignupSrc(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > SIGNUP_SRC_MAX) return undefined;
  return SIGNUP_SRC_PATTERN.test(trimmed) ? trimmed : undefined;
}
