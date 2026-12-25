import { mkdirSync, writeFileSync } from "node:fs";
import { redactSecrets } from "@freepi/shared/secret-patterns";
import "./secret-bip39";
import { resetAllowanceCache, updateAllowanceCache } from "./allowance-counter";
import {
  fetchMe,
  GuestUnavailableError,
  LoginDeniedError,
  LoginTimeoutError,
  type MeSnapshot,
  startGuestSession,
  submitUserConsent,
  UnauthorizedError,
  UpgradeRequiredError,
} from "./auth-flow";
import { parseModelFlag } from "./cli-args";
import { CONSENT_VERSION, hasCurrentConsentReceipt, REPROMPT_CONSENT_TEXT, saveConsentReceipt } from "./consent";
import {
  CredentialsChangedError,
  loadCredentials,
  normalizeOrigin,
  type StoredCredentials,
  saveJwt,
} from "./credentials";
import { applyStartModel } from "./default-model";
import { DEFAULT_BASE_URL } from "./env";
import { reportExperiment } from "./experiment-telemetry";
import { type GravityContextGetter, gravityPixelDisabled } from "./gravity-pixel";
import { formatGuestBonusBox, isHandoffTreatment, LOGIN_VALUE_LINE } from "./guest-handoff";
import { readOneKeypress } from "./keypress";
import {
  emphasize,
  GUEST_REFUSAL_LINE,
  LOGIN_DENIED_LINE,
  LOGIN_REWARD_LINE,
  LOGIN_TIMEOUT_LINE,
  runLoginAuto,
  signedInLine,
} from "./login-ux";
import { STALE_LIST_NOTE, withModelListFallback } from "./model-list-cache";
import { FIRST_TASK_EXPERIMENT, introSkipped, showFirstTaskHint, showIntro } from "./onboarding";
import { clearPendingLogin, FINISH_SIGNIN_LINE, loadPendingLogin } from "./pending-login";
import type { LaunchOptions } from "./pi-launch";
import { DEFENSE_PROVIDER_NAME, PROVIDER_NAME, splitCatalogModels } from "./provider";
import {
  fetchRefillStats,
  formatCreditsBackNudge,
  formatExitRefillCard,
  type RefillCardSession,
  refillStatsFromMe,
  reportRefillCardShown,
  sessionFromStats,
} from "./refill-card";
import { parseResumeFlags, userArgv } from "./run-flags";
import { secretShieldRemovalNotice } from "./secret-shield-notice";
import {
  formatStarterMenu,
  getStarterMarkerPath,
  parseStarterKey,
  STARTER_EXPERIMENT,
  starterChoices,
  starterShownBefore,
} from "./starter";
import type { ClientVersionCheck } from "./update-check";
import { INSTALL_COMMAND } from "./update-message";
import { CLI_VERSION } from "./version";

interface RecentSession {
  id: string;
  modified: Date;
  firstMessage?: string;
  name?: string;
}

export interface RunDeps {
  baseUrl: string;
  agentDir: string;
  credentialsPath: string;
  /** Shows the consent screen, returns true on accept. */
  promptConsent: (text?: string) => Promise<boolean>;
  /** Best-effort browser open; must never throw. May return (or resolve) false when the open failed. */
  openBrowser: (url: string) => unknown;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  launchPi: (opts: LaunchOptions) => Promise<string | void>;
  /**
   * Optional warm-up of the SDK-heavy pi-launch module while the startup version
   * request is in flight. Only called when a stored JWT exists; errors are ignored.
   */
  preloadPi?: () => Promise<unknown>;
  log: (message: string) => void;
  /**
   * Startup update check. Injectable so tests can stub it, mirroring
   * `launchPi`. Called only after the consent gate below has resolved — see
   * `run()`'s comment for why the ordering matters.
   */
  checkClientVersion: (baseUrl: string, cliVersion: string, jwt?: string | null) => Promise<ClientVersionCheck>;
  /**
   * Resume-on-launch seams. Defaults use the real pi session store and a
   * one-keypress TTY prompt. Tests inject these so they never touch a TTY.
   */
  findLatestSession?: (cwd: string, agentDir: string) => Promise<RecentSession | undefined>;
  /** Returning-guest startup prompt. Test seam; default reads one key (Enter = sign in, Esc = stay a guest). */
  promptGuestSignin?: () => Promise<"signin" | "guest" | "aborted">;
  /** retain.first_task: called once when the first-run hint is shown. Test seam; default pings /telemetry/experiment. */
  reportFirstTaskExposure?: () => void;
  /** first_session_starter: one-key read and event report. Test seams; defaults read raw stdin and ping /telemetry/experiment. */
  askStarterKey?: () => Promise<string>;
  reportStarterEvent?: (event: "starter_shown" | "starter_picked") => void;
  stdinIsTTY?: boolean;
  /** Environment and platform used to decide whether a browser sign-in is possible. Default: the process's. */
  env?: Record<string, string | undefined>;
  /** Whether stdout is a real terminal (Gravity pixel gate). Default: process.stdout.isTTY === true. */
  stdoutIsTTY?: boolean;
  platform?: NodeJS.Platform;
  now?: () => Date;
  /**
   * Starts Gravity's pixel in the background and returns the context getter for
   * the ads extension. Called only once the user has accepted the current
   * consent version (which discloses it). Must not block; run() swallows throws.
   */
  startGravityPixel?: (jwt: string) => GravityContextGetter | undefined;
  /** Override for the shared ~/.free-pi/config.json path (tests). */
  configPath?: string;
}

export const GUEST_SIGNIN_PROMPT = `You're using Freepi as a guest. ${LOGIN_REWARD_LINE}\nPress Enter to sign in, or Esc to keep going as a guest.`;

/** Enter = sign in, a bare Esc = stay a guest, Ctrl-C = abort. Anything else (arrow keys, letters) is ignored. */
export function parseGuestSigninKey(raw: string): "signin" | "guest" | "aborted" | undefined {
  if (raw === "\r" || raw === "\n") return "signin";
  if (raw === "\x1b") return "guest";
  if (raw === "" || raw === "\x03" || raw === "\x04") return "aborted";
  return undefined;
}

async function promptGuestSigninInteractive(): Promise<"signin" | "guest" | "aborted"> {
  let prompt = `\n${GUEST_SIGNIN_PROMPT}\n`;
  for (;;) {
    const choice = parseGuestSigninKey(await readOneKeypress(prompt));
    prompt = "";
    if (choice) return choice;
  }
}

/**
 * What a rejected stored token was, read from its (unverified) payload. Only a
 * hint for choosing the sign-in prompt: any decode failure is "unknown".
 */
function storedTokenKind(jwt: string): "guest" | "github" | "unknown" {
  try {
    const claims = JSON.parse(Buffer.from(jwt.split(".")[1] ?? "", "base64url").toString("utf8")) as unknown;
    if (typeof claims !== "object" || claims === null) return "unknown";
    return (claims as { guest?: unknown }).guest === true ? "guest" : "github";
  } catch {
    return "unknown";
  }
}

/** Runs the login (browser sign-in, or the device code as fallback), stores the JWT. */
async function loginFlow(
  deps: RunDeps,
  argv: readonly string[],
  priorJwt: string | null = null,
  onlyIfMissing = true,
  /** Expired credentials kept on disk during the sign-in; replaced only once the new token exists. */
  replace?: StoredCredentials,
): Promise<string> {
  // A timeout or cancel is thrown to the caller, which says one calm line (the in-TUI "/login" hint
  // would be wrong here: the TUI does not exist yet).
  const token = await runLoginAuto(
    {
      baseUrl: deps.baseUrl,
      openBrowser: deps.openBrowser,
      sleep: deps.sleep,
      log: deps.log,
      jwt: priorJwt,
      credentialsPath: deps.credentialsPath,
      boxed: true,
    },
    { forceDevice: argv.includes("--device-login"), env: deps.env, platform: deps.platform },
  );
  // A re-sign-in after an expiry replaces the file only if it still holds the expired token; everything else keeps onlyIfMissing.
  await saveJwt(
    deps.credentialsPath,
    token,
    replace ? { issuer: deps.baseUrl, replaceToken: replace.token } : { issuer: deps.baseUrl, onlyIfMissing },
  );
  // The "one step to finish signing in" marker retires on any successful sign-in — best-effort, and
  // only after the credential is on disk, so a removal failure can never discard the new token.
  await clearPendingLogin(deps.credentialsPath).catch(() => {});
  const me = await fetchMe(deps.baseUrl, token).catch(() => null);
  deps.log(signedInLine(me?.handle));
  return token;
}

export const SIGNIN_NEEDS_TERMINAL_LINE =
  "Your Freepi sign-in has expired and this run can't prompt. Run Freepi interactively to sign in.";

/** Pre-TUI end of a sign-in the user cancelled or let time out. */
function loginEndLine(err: unknown): string {
  return err instanceof LoginDeniedError ? LOGIN_DENIED_LINE : LOGIN_TIMEOUT_LINE;
}
export const SIGNIN_EXPIRED_LINE = `Your Freepi sign-in has expired. ${LOGIN_REWARD_LINE}`;
const DECLINED_CALM_LINE = "OK, Freepi won't start. Run it again if you change your mind.";

async function validateSessionId(value: string): Promise<string | undefined> {
  try {
    // The public SDK entry point does not re-export assertValidSessionId in
    // 0.84.2, but SessionManager's public constructor invokes that exact SDK
    // validator. In-memory keeps this validation side-effect free.
    // Load the SDK only for --session, so normal startup and sign-in stay light.
    const { SessionManager } = await import("@earendil-works/pi-coding-agent");
    SessionManager.inMemory(process.cwd(), { id: value });
    return undefined;
  } catch (err) {
    return `Invalid --session value: ${err instanceof Error ? err.message : String(err)}`;
  }
}

function reportFirstTaskExposure(deps: RunDeps, jwt: string): void {
  if (deps.reportFirstTaskExposure) {
    deps.reportFirstTaskExposure();
    return;
  }
  reportExperiment({ baseUrl: deps.baseUrl, jwt, experiment: FIRST_TASK_EXPERIMENT, event: "offer_shown" });
}

function reportStarterEvent(deps: RunDeps, jwt: string, event: "starter_shown" | "starter_picked"): void {
  reportExperiment({ baseUrl: deps.baseUrl, jwt, experiment: STARTER_EXPERIMENT, event });
}

async function handleStartupUpgradeRequired(
  deps: RunDeps,
  jwt: string | null,
  versionCheck: ClientVersionCheck,
  _canPrompt: boolean,
): Promise<number> {
  const refreshed = await deps.checkClientVersion(deps.baseUrl, CLI_VERSION, jwt).catch(() => versionCheck);
  const blocked: ClientVersionCheck = {
    ...refreshed,
    action: "block",
    latest: refreshed.latest ?? versionCheck.latest,
    min: refreshed.min ?? versionCheck.min,
  };
  const handled = await handleVersionAction(deps, blocked);
  return handled.code ?? 1;
}

async function defaultFindLatestSession(cwd: string, agentDir: string): Promise<RecentSession | undefined> {
  // Import pi-launch lazily: it pulls in the whole pi SDK and TUI modules.
  const { findLatestSession, getSessionDir } = await import("./pi-launch");
  return findLatestSession(cwd, getSessionDir(cwd, agentDir));
}

/**
 * Acts on a non-"ok" version check: a required minimum stops the run with a
 * short manual update message; an optional notice is ignored.
 */
async function handleVersionAction(deps: RunDeps, versionCheck: ClientVersionCheck): Promise<{ code?: number }> {
  if (versionCheck.action !== "block") return {};
  const required = versionCheck.min ?? versionCheck.latest ?? "a newer version";
  deps.log(
    [
      `This version of free-pi-cli is too old (running ${CLI_VERSION}, required ${required}).`,
      "Update it from its repository (the fork may need to be synced with upstream first):",
      `  ${INSTALL_COMMAND}`,
      "Do not use npm or npx: they install the upstream CLI without the FreePi provider.",
    ].join("\n"),
  );
  return { code: 1 };
}

/** The one guest sign-in message, shown under the header on every guest start. */
function guestTrialNote(variant: "control" | "treatment" | undefined): string {
  return isHandoffTreatment(variant)
    ? `\nYou're on a short guest trial — ads pay for it. ${LOGIN_VALUE_LINE}\n`
    : "\nYou're on a short guest trial — ads pay for it. Sign in anytime (/login). GitHub recommended: accounts with GitHub history get the larger daily allowance.\n";
}

/** Orchestrates first-run consent, login, token validation, and pi launch. Returns the process exit code. */
/** The `iss` claim of a JWT (not verified: it only decides which origin a legacy credential belongs to), as an origin. */
function tokenIssuer(token: string): string | undefined {
  try {
    const payload = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")) as {
      iss?: unknown;
    };
    return typeof payload.iss === "string" ? normalizeOrigin(payload.iss) : undefined;
  } catch {
    return undefined;
  }
}

/** Record the issuer on a legacy credential, only if the file still holds that same token without an issuer (a newer sign-in wins). */
async function stampIssuer(credentialsPath: string, token: string, issuer: string): Promise<void> {
  const current = await loadCredentials(credentialsPath);
  if (!current || current.token !== token || current.issuer !== undefined) return;
  await saveJwt(credentialsPath, token, { issuer, replaceToken: token }); // under the lock: never over a newer sign-in or a logout
}

export async function run(deps: RunDeps, argv: readonly string[] = process.argv): Promise<number> {
  argv = userArgv(argv);
  const resumeFlags = parseResumeFlags(argv, true);
  if (resumeFlags.sessionError) {
    deps.log(resumeFlags.sessionError);
    return 1;
  }
  if (argv.some((a) => a === "-p" || a === "--print")) {
    deps.log(
      "free-pi-cli does not support -p/--print or positional prompts yet. Run `free-pi-cli` and type your prompt in the TUI (resume with --session <id> or --continue).",
    );
    return 2;
  }
  if (resumeFlags.session) {
    const invalid = await validateSessionId(resumeFlags.session);
    if (invalid) {
      deps.log(invalid);
      return 1;
    }
  }

  const pending = await loadPendingLogin(deps.credentialsPath);
  if (pending) deps.log(`\n${FINISH_SIGNIN_LINE}\n`);

  let stored = await loadCredentials(deps.credentialsPath).catch((err) => {
    const reason = err instanceof Error ? err.message : String(err);
    deps.log(`Couldn't read ${deps.credentialsPath}: ${reason}. Resolve the file error and run Freepi again.`);
    return undefined;
  });
  if (stored === undefined) return 1;
  const startupOrigin = normalizeOrigin(deps.baseUrl);
  // Every credential saved by 0.6.23 or earlier is {"token": ...} with no issuer. The token's own iss
  // claim decides where it belongs: a foreign iss means the credential was minted by another server —
  // the issuer check below then exits before any request, so the token is never sent to production or
  // stamped as production. Only a token with no usable iss claim counts as the default production
  // origin (#1205). Either way the credential is kept (#1726: clearing it would silently lose the
  // real sign-in).
  if (stored && stored.issuer === undefined) {
    const legacy = stored;
    const issuer = tokenIssuer(legacy.token) ?? normalizeOrigin(DEFAULT_BASE_URL) ?? DEFAULT_BASE_URL;
    stored = { token: legacy.token, issuer };
    if (issuer === startupOrigin) {
      await stampIssuer(deps.credentialsPath, legacy.token, issuer).catch(() => {
        // not recorded on disk this time; it is used with this issuer anyway and stamped on a later start
      });
    }
  }
  let credentialIssuer = stored?.issuer;
  if (credentialIssuer && credentialIssuer !== startupOrigin) {
    deps.log(
      `The stored sign-in belongs to a different Freepi server (${credentialIssuer}). Restore that server URL or run free-pi-cli logout to clear the stored sign-in.`,
    );
    return 1;
  }

  let jwt = stored?.token ?? null;
  const hadJwt = Boolean(jwt);

  // Returning users already have a JWT: warm up the SDK-heavy launcher while the
  // first network call runs, so its module evaluation overlaps the request instead
  // of waiting until after /client-version and /me. /me still starts only after the
  // version gate (its response records return_bonus_card_shown once).
  if (jwt && deps.preloadPi) {
    try {
      void Promise.resolve(deps.preloadPi()).catch(() => {});
    } catch {
      // Preloading is best-effort; launchPi will retry the import later.
    }
  }

  // Startup results (guest trial line, bonus code, notices, hints) are queued and shown
  // inside the TUI under the header, because the TUI clears the screen. Before an early exit they print as before.
  const startupNotes: string[] = [];
  const note = (text: string) => void startupNotes.push(text);
  const flushNotes = () => {
    for (const n of startupNotes.splice(0)) deps.log(n);
  };
  // Version check FIRST, before consent, intro, or sign-in: a user on a
  // too-old version must update (or be told to) before being asked anything.
  // It is an anonymous GET /client-version (the stored JWT is attached only if
  // one exists). Only a required update acts here; a mere "notice" is handled
  // after sign-in as before.
  const checkVersion = withModelListFallback({
    check: (j) => deps.checkClientVersion(deps.baseUrl, CLI_VERSION, j),
    agentDir: deps.agentDir,
    origin: startupOrigin ?? deps.baseUrl,
    addNote: note,
    dropNote: (t) => {
      const i = startupNotes.indexOf(t);
      if (i >= 0) startupNotes.splice(i, 1);
    },
  });
  let versionCheck = await checkVersion(jwt);
  if (versionCheck.action === "block") {
    const handled = await handleVersionAction(deps, versionCheck);
    if (handled.code !== undefined) return handled.code;
  }

  // One stored-token /me serves the consent check, the startup snapshot, the refill stats and the TUI's first meter
  // render (#1912). It starts only after a required update has been handled: GET /me records return_bonus_card_shown
  // once per user, so a run that exits on the update block must not have fetched it.
  const prefetchJwt = jwt;
  const prefetchMe = prefetchJwt
    ? fetchMe(deps.baseUrl, prefetchJwt).then(
        (m) => ({ m, at: Date.now() }),
        (error: unknown) => ({ error }),
      )
    : undefined;

  const interactive = deps.stdinIsTTY ?? process.stdin.isTTY === true;
  /** Startup sign-in offers never block a scripted run: no TTY, a prompt on the command line, or print mode. */
  const canPrompt = interactive && !resumeFlags.hasPrompt && !argv.some((a) => a === "-p" || a === "--print");
  /** What the rejected stored token was, when the server refused it. */
  /** The rejected token itself; sent on sign-in only when it was a guest token (links the guest-to-GitHub bonus). */
  let rejectedJwt: string | undefined;
  let rejectedKind: "guest" | "github" | "unknown" = "unknown";
  let startedGuestThisRun = false;
  let signedInAfterExpiry = false;
  let guestHandoffVariant: "control" | "treatment" | undefined;
  /** Set only on a first-run guest start when retain.first_task is on and this user is in treatment. */
  let showFirstTask = false;
  /** True once the user has accepted CONSENT_VERSION (the one that discloses the Gravity pixel). */
  let consentCurrent = false;
  /** The expired credentials, still on disk while the user signs in again. */
  let expiredStored: StoredCredentials | undefined;
  /** A former signed-in user whose login expired: the consent screen is skipped before sign-in. */
  let skipConsent = false;
  /** The consent screen was shown and accepted in this run. */
  let consentAccepted = false;
  /** Every accepted consent screen leaves a local receipt; only that receipt lets an expired login skip the screen. */
  const promptConsent = async (text?: string): Promise<boolean> => {
    if (!(await deps.promptConsent(text))) return false;
    await saveConsentReceipt(deps.agentDir).catch(() => {
      // no receipt: the next expired login shows the screen again, which is the safe side
    });
    return true;
  };
  const askConsent = async (): Promise<number | undefined> => {
    if (await promptConsent()) {
      consentAccepted = true;
      return undefined;
    }
    if (!interactive) return 1;
    deps.log(DECLINED_CALM_LINE);
    return 0;
  };

  if (jwt) {
    try {
      const first = await prefetchMe!;
      if ("error" in first) throw first.error;
      // Undefined = no usable consent_version in the response.
      const v = first.m?.consent_version;
      const serverConsent = typeof v === "string" || v === null ? v : undefined;
      // Re-consent: undefined = old server that doesn't report it, so skip.
      // Declining asks again next startup (nothing is remembered locally).
      consentCurrent = serverConsent === CONSENT_VERSION;
      if (serverConsent !== undefined && serverConsent !== CONSENT_VERSION) {
        if (!(await promptConsent(REPROMPT_CONSENT_TEXT))) {
          // A non-interactive run already got the "needs a terminal" text from the prompt and did not run: exit 1.
          if (!interactive) return 1;
          deps.log(DECLINED_CALM_LINE);
          return 0;
        }
        consentCurrent = true;
        try {
          await submitUserConsent(deps.baseUrl, jwt, CONSENT_VERSION);
        } catch (err) {
          // A dead JWT goes to the outer handler (clear + re-login); 426 self-heals;
          // anything else just means it was not recorded and we ask again next startup.
          if (err instanceof UnauthorizedError || err instanceof UpgradeRequiredError) throw err;
        }
      }
    } catch (err) {
      if (err instanceof UpgradeRequiredError) {
        return handleStartupUpgradeRequired(deps, jwt, versionCheck, canPrompt);
      }
      if (err instanceof UnauthorizedError) {
        rejectedKind = storedTokenKind(jwt);
        rejectedJwt = jwt;
        // The expired credentials stay on disk until a new token (signed-in or guest) replaces them, so a declined
        // consent, an abandoned retry or a failed guest start is still an expired login next time, not a first run.
        // Only a former signed-in user skips the consent screen (a former guest's sign-in creates a new account), and only
        // when this device holds a receipt for the current version: the sign-in records CONSENT_VERSION on a new account.
        skipConsent = canPrompt && rejectedKind === "github" && (await hasCurrentConsentReceipt(deps.agentDir));
        // Another terminal may have signed in or out since startup read the file: use what is there now.
        const onDisk = await loadCredentials(deps.credentialsPath).catch(() => null);
        if (onDisk && onDisk.token !== stored?.token) {
          deps.log(new CredentialsChangedError().message);
          return 1;
        }
        expiredStored = onDisk ?? undefined;
        jwt = null;
        credentialIssuer = undefined;
      }
      // Non-401 errors (network blip, 5xx) are not our cue to re-login;
      // fall through and let pi surface the real problem on first use.
    }
  }

  if (!jwt) {
    // A rejected sign-in is still on disk and this run cannot prompt (no TTY, a positional prompt, or
    // --print): minting a guest over it would strand the account behind a guest identity. Tell the
    // user to sign in interactively instead.
    if (expiredStored && !canPrompt) {
      deps.log(SIGNIN_NEEDS_TERMINAL_LINE);
      return 1;
    }
    // An expired token is not a first run. A former signed-in user with a local receipt for the current version
    // already accepted the terms here, so the screen is skipped (a stale account consent is re-asked after sign-in).
    // A former signed-in user goes back to sign-in (never a fresh guest session); a former guest is offered it.
    // If sign-in fails, or the run can't prompt, fall through to the guest start.
    if (!skipConsent) {
      const exit = await askConsent();
      if (exit !== undefined) return exit;
    }
    if (expiredStored && canPrompt && rejectedKind !== "unknown") {
      try {
        if (rejectedKind === "github") {
          deps.log(`\n${SIGNIN_EXPIRED_LINE}\n`);
        }
        const choice =
          rejectedKind === "github" ? "signin" : await (deps.promptGuestSignin ?? promptGuestSigninInteractive)();
        if (choice === "aborted") {
          deps.log("Aborted.");
          return 1;
        }
        if (choice === "signin") {
          jwt = await loginFlow(deps, argv, rejectedKind === "guest" ? rejectedJwt : null, true, expiredStored);
          expiredStored = undefined;
          credentialIssuer = startupOrigin;
          signedInAfterExpiry = true; // consent is checked against the account below, once /me is read
        }
      } catch (err) {
        if (err instanceof UpgradeRequiredError) {
          return handleStartupUpgradeRequired(deps, null, versionCheck, canPrompt);
        }
        if (err instanceof CredentialsChangedError) {
          deps.log(err.message);
          return 1;
        }
        if (rejectedKind === "github") {
          // A former signed-in user must never silently become a guest. A timeout or browser cancel is
          // the user's own choice (calm line, exit 0); anything else is a failure worth explaining (exit 1).
          if (err instanceof LoginTimeoutError || err instanceof LoginDeniedError) {
            deps.log(loginEndLine(err));
            return 0;
          }
          const reason = (err instanceof Error && err.message ? err.message : "unknown error").replace(/\.$/, "");
          deps.log(`Couldn't finish sign-in: ${reason}. Run free-pi-cli again to retry.`);
          return 1;
        }
        deps.log("\nCouldn't finish sign-in. Continuing as a guest.\n");
      }
    }
  }

  if (!jwt) {
    // A former guest who stays a guest gets a new guest account: that one needs the consent screen. The expired
    // credentials stay until the new guest (or fallback sign-in) token replaces them.
    if (!consentAccepted) {
      const exit = await askConsent();
      if (exit !== undefined) return exit;
    }
    // First-run onboarding — shown here (first-run only) above the
    // guest-trial or sign-in instructions the user must read, so it
    // survives the pi TUI taking over the screen. Returning users (JWT on
    // disk) skip this branch.
    try {
      const guest = await startGuestSession(deps.baseUrl, CONSENT_VERSION);
      await saveJwt(
        deps.credentialsPath,
        guest.token,
        expiredStored
          ? { issuer: deps.baseUrl, replaceToken: expiredStored.token }
          : { issuer: deps.baseUrl, onlyIfMissing: true },
      );
      jwt = guest.token;
      credentialIssuer = startupOrigin;
      startedGuestThisRun = true;
      showIntro(deps.log);
      note(guestTrialNote(guest.guestHandoffVariant));
      if (guest.claimCode && guest.githubBonusCredits) {
        note(`${emphasize(formatGuestBonusBox(guest.claimCode, guest.githubBonusCredits).join("\n"))}\n`);
      }
      guestHandoffVariant = guest.guestHandoffVariant;
      showFirstTask = guest.firstTaskVariant === "treatment" && !resumeFlags.hasPrompt;
    } catch (err) {
      if (err instanceof UpgradeRequiredError) {
        return handleStartupUpgradeRequired(deps, null, versionCheck, canPrompt);
      }
      if (err instanceof CredentialsChangedError) {
        deps.log(err.message);
        return 1;
      }
      if (!(err instanceof GuestUnavailableError)) throw err;
      deps.log(`\n${GUEST_REFUSAL_LINE}`);
      try {
        jwt = await loginFlow(deps, argv, null, true, expiredStored);
        credentialIssuer = startupOrigin;
        showIntro(deps.log);
      } catch (loginErr) {
        if (loginErr instanceof UpgradeRequiredError) {
          return handleStartupUpgradeRequired(deps, null, versionCheck, canPrompt);
        }
        if (loginErr instanceof CredentialsChangedError) {
          deps.log(loginErr.message);
          return 1;
        }
        if (loginErr instanceof LoginTimeoutError || loginErr instanceof LoginDeniedError) {
          deps.log(loginEndLine(loginErr));
          return 0;
        }
        throw loginErr;
      }
    }
    consentCurrent = true;
  }

  let preservedPreviousList = false;
  const refreshVersionCheck = async (nextJwt: string | null, prev: ClientVersionCheck): Promise<ClientVersionCheck> => {
    const next = await checkVersion(nextJwt).catch((): ClientVersionCheck => ({ action: "ok", failed: true }));
    if (next.failed && !next.models?.length && prev.models?.length) {
      preservedPreviousList = true;
      if (!startupNotes.includes(STALE_LIST_NOTE)) note(STALE_LIST_NOTE);
      return {
        ...next,
        models: prev.models,
        ...(next.model === undefined && prev.model !== undefined ? { model: prev.model } : {}),
      };
    }
    preservedPreviousList = false;
    return next;
  };

  // First run: the early check had no account, so ask again now that there is a
  // JWT (experiment assignment and the model list are per user).
  // Same after any token replacement, so a list saved for the old account is never shown to the new one.
  if (!hadJwt || signedInAfterExpiry || jwt !== stored?.token)
    versionCheck = await refreshVersionCheck(jwt, versionCheck);
  if (versionCheck.action === "block") {
    const handled = await handleVersionAction(deps, versionCheck);
    if (handled.code !== undefined) return handled.code;
  }

  // Server-driven one-line notice (e.g. a data-handling disclosure during a
  // free-model trial). Printed to the terminal only — it never touches the
  // completion messages, so it is not part of the model context.
  if (versionCheck.notice) note(versionCheck.notice);

  let me: MeSnapshot | null = null;
  /** When `me` was fetched; the TUI reuses it for its first render only while it is fresh. */
  let meAt = 0;
  if (prefetchMe && jwt === prefetchJwt) {
    const first = await prefetchMe;
    if ("m" in first && first.m) {
      me = first.m;
      meAt = first.at;
    }
  }
  // A failed prefetch (5xx, network error) leaves the account state unknown, not "signed out": ask again, as before.
  if (!me) {
    me = await fetchMe(deps.baseUrl, jwt).catch(() => null);
    meAt = Date.now();
  }
  // Returning guest (valid stored guest token): offer GitHub sign-in before the TUI takes over.
  // Only once consent is confirmed: the sign-in submits CONSENT_VERSION, so the user must have seen it.
  if (me?.guest && !startedGuestThisRun && canPrompt && consentCurrent) {
    try {
      const choice = await (deps.promptGuestSignin ?? promptGuestSigninInteractive)();
      if (choice === "aborted") {
        flushNotes();
        deps.log("Aborted.");
        return 1;
      }
      if (choice === "signin") {
        jwt = await loginFlow(deps, argv, jwt, false);
        credentialIssuer = startupOrigin;
        signedInAfterExpiry = true; // account changed: check the account's own consent record below
        me = await fetchMe(deps.baseUrl, jwt).catch(() => null);
        meAt = Date.now();
        // The model list and experiments are per account; a guest's list can be shorter.
        versionCheck = await refreshVersionCheck(jwt, versionCheck);
        // The refreshed result can differ from the one the update gate already acted on (e.g. a required update).
        if (versionCheck.action === "block") {
          const handled = await handleVersionAction(deps, versionCheck);
          if (handled.code !== undefined) return handled.code;
        }
      }
    } catch (err) {
      if (err instanceof UpgradeRequiredError) {
        return handleStartupUpgradeRequired(deps, jwt, versionCheck, canPrompt);
      }
      deps.log("\nCouldn't finish sign-in. Continuing as a guest.\n");
    }
  }
  // Signed in again after an expiry, or upgraded from a guest to a GitHub account: the account's recorded
  // consent must be current. The local receipt only proves this OS profile accepted; the account's own record
  // is checked here. A screen already accepted in this run is just sent, not shown twice.
  if (signedInAfterExpiry) {
    const v = me?.consent_version;
    // Same meaning as the startup check: undefined = an old server that does not report it (consent stays unconfirmed).
    if (v === CONSENT_VERSION) consentCurrent = true;
    else if (typeof v === "string" || v === null) {
      if (!consentAccepted && !(await promptConsent(REPROMPT_CONSENT_TEXT))) {
        flushNotes();
        deps.log(DECLINED_CALM_LINE);
        return 0;
      }
      await submitUserConsent(deps.baseUrl, jwt, CONSENT_VERSION).catch(() => {
        // not recorded this time; the startup check asks again next run
      });
      consentCurrent = true;
    } else {
      consentCurrent = consentAccepted;
    }
  }
  let getGravityContext: GravityContextGetter | undefined;
  const runtimeEnv = deps.env ?? process.env;
  const gravityOff = gravityPixelDisabled(runtimeEnv);
  // Gravity's pixel sends device/session data and is only shown alongside ads in the interactive TUI; skip pipes and CI.
  const ttyForPixel =
    (deps.stdinIsTTY ?? process.stdin.isTTY === true) && (deps.stdoutIsTTY ?? process.stdout.isTTY === true);
  if (consentCurrent && ttyForPixel && !gravityOff && !runtimeEnv.CI) {
    try {
      const pixel = deps.startGravityPixel?.(jwt);
      if (pixel) {
        // Recreate the pixel when /login switches the JWT mid-session (Gravity identity/attribution must follow the account).
        const reset = (token: string) => {
          resetAllowanceCache();
          try {
            (pixel as GravityContextGetter & { reset?: (token: string) => void }).reset?.(token) ??
              pixel.updateToken?.(token);
          } catch {
            // keep old identity; pixel is optional
          }
        };
        (pixel as GravityContextGetter & { reset?: (token: string) => void }).reset = reset;
        getGravityContext = pixel;
      }
    } catch {
      // The pixel is optional; never let it stop startup.
    }
  }

  // Same gate as the pixel: only after the current consent version was accepted, in an interactive
  // TTY, and not when the pixel is switched off or the run is piped/CI.
  const adEnabled = consentCurrent && ttyForPixel && !gravityOff && !runtimeEnv.CI;
  const adContext = adEnabled ? { redact: (text: string) => redactSecrets(text) } : undefined;

  if (me) updateAllowanceCache(me);
  guestHandoffVariant = me?.experiments?.guest_handoff ?? guestHandoffVariant;
  // A returning guest (stored guest token) gets the same sign-in note on every start; a new guest got it above.
  if (me?.guest && !startedGuestThisRun) note(guestTrialNote(guestHandoffVariant));
  if (showFirstTask) {
    showFirstTaskHint(note);
    reportFirstTaskExposure(deps, jwt);
  }
  const startRefill = refillStatsFromMe(me);
  const refillSession: RefillCardSession = sessionFromStats(startRefill);
  // Skip the redundant "Your credits are back" startup note when the footer already shows credits.
  const creditsBack = startRefill && !me?.visible_allowance ? formatCreditsBackNudge(startRefill) : undefined;
  if (creditsBack) {
    note(`\n${creditsBack}`);
    void reportRefillCardShown({ baseUrl: deps.baseUrl, jwt });
  }

  // --model <id> (the homepage copies it for a model's ad): saved as the default when the server serves that id.
  const modelFlag = parseModelFlag(argv);
  if (modelFlag.requested) {
    const split = splitCatalogModels(versionCheck.models ?? []);
    const served = [
      ...split.main.map((m) => ({ id: m.id, provider: PROVIDER_NAME })),
      ...split.defense.map((m) => ({ id: m.id, provider: DEFENSE_PROVIDER_NAME })),
    ];
    const problem = applyStartModel(deps.agentDir, modelFlag.id, served);
    if (problem) note(`\n${problem}\n`);
  }

  let session = resumeFlags.session;
  const lookupLatest = deps.findLatestSession ?? defaultFindLatestSession;
  if (!session && resumeFlags.continueLast && !resumeFlags.startNew) {
    session = (await lookupLatest(process.cwd(), deps.agentDir))?.id;
    if (!session) note("No earlier session in this folder; starting a new one.");
  }

  let initialMessage: string | undefined;

  // first_session_starter (treatment only): offer three starter prompts once, on a new user's first launch.
  // The server only assigns users with no earlier requests; the marker makes it once per machine.
  if (
    versionCheck.experiments?.[STARTER_EXPERIMENT]?.variant === "treatment" &&
    !initialMessage &&
    !session &&
    !resumeFlags.startNew &&
    canPrompt &&
    !introSkipped() &&
    !starterShownBefore(deps.agentDir)
  ) {
    const choices = starterChoices();
    if (choices) {
      try {
        mkdirSync(deps.agentDir, { recursive: true });
        writeFileSync(getStarterMarkerPath(deps.agentDir), "1");
      } catch {}
      const report = (event: "starter_shown" | "starter_picked") =>
        deps.reportStarterEvent ? deps.reportStarterEvent(event) : reportStarterEvent(deps, jwt, event);
      deps.log(formatStarterMenu(choices));
      report("starter_shown");
      const picked = parseStarterKey(await (deps.askStarterKey ?? (() => readOneKeypress("")))(), choices.length);
      if (picked === "abort") {
        flushNotes();
        deps.log("Aborted.");
        return 1;
      }
      if (picked !== "dismiss") {
        report("starter_picked");
        initialMessage = choices[picked]!.prompt;
        note(`Sending: ${choices[picked]!.label}\n`);
      }
    }
  }

  const shieldNotice = secretShieldRemovalNotice(deps.agentDir, deps.configPath);
  if (shieldNotice) note(shieldNotice);

  let finalSessionId: string | undefined;
  let launchError: unknown | undefined;
  let exitHandled = false;
  const onSessionEnd = async (id: string) => {
    exitHandled = true;
    const currentJwt = jwt ?? (await loadCredentials(deps.credentialsPath).catch(() => null))?.token;
    const endRefill = currentJwt ? await fetchRefillStats(deps.baseUrl, currentJwt).catch(() => undefined) : undefined;
    const exitCard = formatExitRefillCard(refillSession, endRefill);
    if (exitCard) {
      refillSession.shown = true;
      deps.log(`\n${exitCard}`);
      if (currentJwt) void reportRefillCardShown({ baseUrl: deps.baseUrl, jwt: currentJwt });
    }
    deps.log(
      id
        ? `\nfree-pi session ended. Start it again anytime:  free-pi-cli --session ${id}`
        : "\nfree-pi session ended. Start it again anytime:  free-pi-cli",
    );
  };
  try {
    const launched = deps
      .launchPi({
        baseUrl: deps.baseUrl,
        jwt,
        credentialIssuer,
        agentDir: deps.agentDir,
        credentialsPath: deps.credentialsPath,
        session,
        model: versionCheck.model,
        models: versionCheck.models,
        listIsSaved: () => checkVersion.fromSavedList() || preservedPreviousList,
        getGravityContext,
        adContext,
        guest: Boolean(me?.guest),
        startupMe: me ? { me, jwt, at: meAt } : undefined,
        refillCard: refillSession,
        onSessionEnd,
        guestHandoffVariant,
        choiceArm: me?.choice_prompts_arm,
        initialMessage,
        startupNotes: startupNotes.splice(0),
        noServingRecovery: versionCheck.experiments?.no_serving_recovery?.variant === "treatment",
      })
      .then(
        (id) => ({ kind: "returned" as const, id }),
        (err: unknown) => ({ kind: "threw" as const, err }),
      );
    const raced = await launched;
    if (raced.kind === "returned") {
      if (typeof raced.id === "string") finalSessionId = raced.id;
    } else launchError = raced.err;
  } finally {
  }

  if (launchError) throw launchError;

  if (!exitHandled) {
    await onSessionEnd(finalSessionId ?? "");
  }
  return 0;
}
