// free-pi's slash commands — /close-other-session (self-service lease reset),
// /rename, /exit and account commands. One inline extension
// (free-pi-commands) registers them.
import type { ExtensionAPI, ExtensionContext, InlineExtension } from "@earendil-works/pi-coding-agent";
import { BYO_SUMMARY_ENTRY, privateMessageIndexes } from "@freepi/pi-ads";
import type { ExperimentVariant } from "@freepi/shared";
import { notifyAllowance, resetAllowanceCache, updateAllowanceCache } from "./allowance-counter";
import { fetchMe, LoginDeniedError, LoginTimeoutError } from "./auth-flow";
import { type BigTurnGuard, COMPACT_OFFER_MIN_TOKENS, roughTokens } from "./big-turn";
import { openBrowser } from "./browser";
import { BTW_DESCRIPTION, createBtwState, handleBtwCommand } from "./btw";
import { clearJwt, loadCredentials, type StoredCredentials, saveJwt } from "./credentials";
import { withoutModelPersistence } from "./default-model";
import { parseErrorEnvelope, rawErrorMessage } from "./error-notice";
import { GUEST_NEAR_WALL_LINE, isHandoffTreatment, LOGIN_VALUE_LINE, SIGNED_IN_CONTINUE_LINE } from "./guest-handoff";
import { LOGIN_DENIED_LINE, LOGIN_REWARD_LINE, LOGIN_TIMEOUT_LINE, runLoginAuto, signedInLine } from "./login-ux";
import { type LogoutResult, runLogout } from "./logout";
import { pickerEntry } from "./model-picker";
import { clearPendingLogin } from "./pending-login";
import { DEFENSE_PROVIDER_NAME, PROVIDER_NAME } from "./provider";
import {
  AUTO_NOTIFY,
  AUTO_SAVE_FAILED_NOTIFY,
  NOT_SENT_NOTIFY,
  type SavedCreditsCheck,
  type SavedCreditsGuard,
} from "./saved-credits";
import {
  REMOVED_SLASH_COMMANDS,
  removedSlashCommandMessage,
  SECRET_SHIELD_REMOVED_COMMAND_MESSAGE,
} from "./secret-shield-notice";
import { fetchStatusText } from "./status";
import { showUsage } from "./usage";

interface CreateCommandsOptions {
  baseUrl: string;
  /** Reads the current JWT from the cli's credential store. May be async. */
  getToken: () => string | Promise<string>;
  fetchImpl?: typeof fetch;
  /** Injected in tests; defaults to browser.ts's opener. */
  openBrowserImpl?: (url: string) => unknown;
  /** Injected in tests; defaults to process.platform. */
  platform?: NodeJS.Platform;
  /** Set after a successful /login so the next restart uses the GitHub JWT. */
  credentialsPath?: string;
  agentDir?: string;
  /** Called with the new GitHub JWT after /login succeeds. */
  onLogin?: (token: string) => void;
  /** True while this process is still on a guest JWT. */
  isGuest?: () => boolean;
  /** Clock for the sign-in guard. Injected in tests; defaults to Date.now. */
  now?: () => number;
  /** Injected in tests; defaults to a real setTimeout sleep. */
  sleep?: (ms: number) => Promise<void>;
  /** Sticky guest-handoff variant. Missing = control. */
  variant?: ExperimentVariant | (() => ExperimentVariant | undefined);
  /** Warns before one message on a premium model would use a large share of the premium credits (big-turn.ts). */
  bigTurn?: BigTurnGuard;
  /** Free models from the catalog, best first. Used by bigTurn to compact on a free model before sending. */
  freeModels?: () => Array<{ provider: string; id: string }>;
  /** The skill extension runs the large-turn check after previewing expansion. */
  deferSkillBigTurn?: boolean;
  /** Asks before a message would spend the bought-or-given credits (saved-credits.ts). Absent = no gate. */
  savedCredits?: SavedCreditsGuard;
  /** Reads/writes the spendBonusCredits config key for /spend-bonus-credits. Absent = command not registered. */
  spendMode?: { read: () => boolean; write: (auto: boolean) => boolean };
  /** /login uses the GitHub device code. Defaults to the startup --device-login flag (FREEPI_DEVICE_LOGIN is read by runLoginAuto). */
  forceDevice?: boolean;
}

/** Runs the existing large-turn decision for one input, while keeping the text
 * shown in the editor separate from the text measured by the guard. */
export async function checkBigTurnInput(
  guard: BigTurnGuard,
  freeModels: (() => Array<{ provider: string; id: string }>) | undefined,
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  measuredText: string,
  restoreText = measuredText,
): Promise<boolean> {
  let context: number;
  try {
    // pi has no estimate right after a compaction; count only the new text then.
    context = ctx.getContextUsage()?.tokens ?? 0;
  } catch {
    context = 0;
  }
  const freeRef = freeModels?.().find(
    (f) => !(ctx.model && ctx.model.provider === f.provider && ctx.model.id === f.id),
  );
  const freeModel = freeRef ? ctx.modelRegistry.find(freeRef.provider, freeRef.id) : undefined;
  const choice = await guard.check({
    model: ctx.model,
    sessionId: ctx.sessionManager.getSessionId(),
    inputTokens: context + roughTokens(measuredText),
    canCompact: freeModel !== undefined && ctx.isIdle() && context >= COMPACT_OFFER_MIN_TOKENS,
    select: (title, options) => ctx.ui.select(title, options),
    notify: (m, level) => ctx.ui.notify(m, level ?? "info"),
  });
  if (choice === "send") return false;
  if (choice === "compact" && freeModel) {
    const originalModel = ctx.model;
    ctx.ui.setEditorText(restoreText);
    const switched = await withoutModelPersistence(() => pi.setModel(freeModel)).catch(() => false);
    if (!switched) {
      ctx.ui.notify("Could not switch to the free model to compact. Your message is back in the editor.", "warning");
      return true;
    }
    const restore = async () => {
      if (originalModel && ctx.model?.provider === freeModel.provider && ctx.model?.id === freeModel.id) {
        try {
          await withoutModelPersistence(() => pi.setModel(originalModel));
        } catch {
          /* best-effort restore */
        }
      }
    };
    if (!ctx.isIdle()) {
      await restore();
      ctx.ui.notify("Could not compact while a turn is running. Your message is back in the editor.", "warning");
      return true;
    }
    ctx.compact({
      onComplete: () => {
        void restore().finally(() => {
          ctx.ui.notify(`Session compacted with ${freeModel.id}. Press Enter to send your message.`, "info");
        });
      },
      onError: (error) => {
        void restore().finally(() => {
          if (/cancel/i.test(error.message)) return;
          ctx.ui.notify("Could not compact the session. Your message is back in the editor.", "warning");
        });
      },
    });
    return true;
  }
  if (choice === "fresh") {
    const ui = ctx.ui;
    setTimeout(() => {
      guard
        .startFresh()
        .then(() => ui.setEditorText(restoreText))
        .catch(() => ui.setEditorText(restoreText));
    }, 0);
  } else {
    ctx.ui.setEditorText(restoreText);
    ctx.ui.notify("Not sent. Your message is back in the editor.", "info");
  }
  return true;
}

/** Minimal shape of the command context we use — just the notify surface. */
interface NotifyContext {
  ui: { notify(message: string, type?: "info" | "warning" | "error"): void };
}

// ---- /close-other-session -------------------------------------------------

/**
 * Force-releases the caller's own stuck session lease via POST /session/reset.
 * Never throws — every failure resolves to a friendly notify line.
 */
export async function closeOtherSession(opts: CreateCommandsOptions, ctx: NotifyContext): Promise<void> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  try {
    const token = await opts.getToken();
    const res = await fetchImpl(new URL("/session/reset", opts.baseUrl), {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      redirect: "error",
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      ctx.ui.notify("Couldn't reset your session (the server said no) — try again in a moment.", "error");
      return;
    }
    const { SessionResetResponseSchema } = await import("@freepi/shared/api");
    const parsed = SessionResetResponseSchema.safeParse(await res.json());
    const released = parsed.success ? parsed.data.released : false;
    ctx.ui.notify(
      released ? "Cleared your other session — you can start a new one now." : "No other session was running.",
      "info",
    );
  } catch {
    ctx.ui.notify("Couldn't reach Freepi to reset your session — check your connection.", "error");
  }
}

// ---- /login ---------------------------------------------------------------

/**
 * Retry sign-in (browser sign-in, GitHub device code as fallback). Used after an abandoned attempt, when
 * guest allowance runs out, or when the user wants the signed-in daily allowance.
 * Never throws.
 */
function resolveHandoffVariant(opts: CreateCommandsOptions): ExperimentVariant | undefined {
  return typeof opts.variant === "function" ? opts.variant() : opts.variant;
}

export const LOGIN_IN_PROGRESS_LINE =
  "A sign-in is already in progress. Finish it in your browser, or wait for it to expire before trying again.";

/**
 * One sign-in at a time, shared by /login and the automatic guest sign-in. The browser connect link is
 * valid for 30 minutes, so a stalled attempt is only considered stale after 35 minutes; it still cannot
 * publish a token once a newer attempt has replaced it.
 */
const LOGIN_ATTEMPT_MAX_MS = 35 * 60_000;
let loginAttempt: { id: number; startedAt: number } | undefined;
let loginAttemptSeq = 0;

/** Test-only: bun runs every test file in one process, so a test that leaves a runLogin unsettled would block later tests. */
export function resetLoginAttemptForTests(): void {
  loginAttempt = undefined;
}

export async function runLogin(opts: CreateCommandsOptions, ctx: NotifyContext, lead?: string): Promise<boolean> {
  const startedAt = (opts.now ?? Date.now)();
  if (loginAttempt && startedAt - loginAttempt.startedAt < LOGIN_ATTEMPT_MAX_MS) {
    ctx.ui.notify(LOGIN_IN_PROGRESS_LINE, "info");
    return false;
  }
  const attempt = { id: ++loginAttemptSeq, startedAt };
  loginAttempt = attempt;
  try {
    return await runLoginUnguarded(opts, ctx, lead, () => loginAttempt?.id === attempt.id);
  } finally {
    if (loginAttempt === attempt) loginAttempt = undefined; // a stale attempt must not clear a newer one's guard
  }
}

async function runLoginUnguarded(
  opts: CreateCommandsOptions,
  ctx: NotifyContext,
  lead?: string,
  isCurrent: () => boolean = () => true,
): Promise<boolean> {
  // The device-code prompt (formatDeviceCodePrompt) already opens with the reward lines.
  // pi's showStatus replaces the previous status when two info notifies arrive back to back, so
  // every progress line is re-sent with the lines before it (lead line, URL, code, waiting line).
  const lines: string[] = lead ? [lead] : [];
  if (lead) ctx.ui.notify(lead, "info"); // immediate feedback while the sign-in request is made
  try {
    const variant = resolveHandoffVariant(opts);
    const token = await runLoginAuto(
      {
        baseUrl: opts.baseUrl,
        openBrowser: opts.openBrowserImpl ?? openBrowser,
        sleep: opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
        log: (message) => {
          lines.push(message.trim());
          ctx.ui.notify(lines.filter(Boolean).join("\n"), "info");
        },
        jwt: await opts.getToken(),
        fetchImpl: opts.fetchImpl,
        variant,
        credentialsPath: opts.credentialsPath,
      },
      { forceDevice: opts.forceDevice ?? process.argv.includes("--device-login"), platform: opts.platform },
    );
    // A stale attempt must not overwrite the token of a newer sign-in that replaced its guard.
    if (!isCurrent()) return false;
    resetAllowanceCache();
    if (opts.credentialsPath) {
      await saveJwt(opts.credentialsPath, token, { issuer: opts.baseUrl });
      // The "one step to finish signing in" marker retires on any successful sign-in — best-effort,
      // and only after the credential is on disk, so a removal failure never discards the new token.
      await clearPendingLogin(opts.credentialsPath).catch(() => {});
    }
    opts.onLogin?.(token);
    const me = await fetchMe(opts.baseUrl, token).catch(() => null);
    ctx.ui.notify(isHandoffTreatment(variant) ? SIGNED_IN_CONTINUE_LINE : signedInLine(me?.handle), "info");
    return true;
  } catch (err) {
    if (!isCurrent()) return false;
    if (err instanceof LoginTimeoutError) {
      ctx.ui.notify(LOGIN_TIMEOUT_LINE, "info");
      return false;
    }
    if (err instanceof LoginDeniedError) {
      ctx.ui.notify(LOGIN_DENIED_LINE, "info");
      return false;
    }
    const reason = err instanceof Error && err.message ? `: ${err.message.replace(/\.$/, "")}` : "";
    ctx.ui.notify(`Couldn't finish sign-in${reason}. Run /login to try again.`, "error");
    return false;
  }
}

/** The slice of pi's InteractiveMode that /login touches. */
interface LoginMode {
  showStatus(message: string): void;
  showWarning(message: string): void;
  showError(message: string): void;
}

/**
 * Pi runs its built-in /login (provider auth picker) through InteractiveMode.handleLoginCommand
 * and cannot override a built-in, so replace that method on our own instance.
 * free-pi has one login command: browser sign-in with the GitHub device code as fallback. The only argument read is
 * `--device-login` (pi passes the text after "/login ").
 */
export function installLoginHandler(mode: object, opts: CreateCommandsOptions): void {
  const m = mode as LoginMode;
  (mode as { handleLoginCommand: unknown }).handleLoginCommand = (args?: string) => {
    // runLogin re-sends the lines so far with each progress notify (showStatus replaces the last status).
    const notify = (message: string, type?: "info" | "warning" | "error") => {
      if (type === "error") return m.showError(message);
      if (type === "warning") return m.showWarning(message);
      m.showStatus(message);
    };
    const forceDevice = args?.split(/\s+/).includes("--device-login") ? true : opts.forceDevice;
    return runLogin({ ...opts, forceDevice }, { ui: { notify } });
  };
}

export const LOGOUT_DONE_LINE = "Signed out of Freepi. Restart Freepi to sign in again.";
const LOGOUT_DONE_REPLACED_LINE =
  "Signed out of Freepi everywhere. The credentials file now belongs to a different sign-in — it was left in place. Restart Freepi to sign in again.";
export const LOGOUT_LOCAL_ONLY_LINE =
  "Signed out on this computer. We could not reach Freepi to end other sessions; sign out of all terminals at freepi.ai/dashboard (Privacy, Sign out of all terminals) to be sure.";
const LOGOUT_LOCAL_REPLACED_LINE =
  "Signed out locally — but Freepi couldn't confirm remote sign-out, so other copies of your sign-in may still work. The credentials file belongs to a different sign-in now — it was left in place. Restart Freepi to sign in again.";
const LOGOUT_OTHER_SERVER_LINE =
  "Signed out locally — your sign-in was issued by a different Freepi server, so its token was never sent to this one. It may still work until it expires. Restart Freepi to sign in again.";
export const LOGOUT_OTHER_SERVER_REPLACED_LINE =
  "Remote sign-out was skipped because this sign-in belongs to a different Freepi server, so its token was never sent here. The credentials file now belongs to a different sign-in — it was left in place. Restart Freepi to continue with that sign-in.";
const LOGOUT_UNKNOWN_ISSUER_LINE =
  "Signed out locally. Remote sign-out was skipped because the token's issuer is unknown. The sign-in may still work until it expires. Restart Freepi to sign in again.";
const LOGOUT_UNKNOWN_ISSUER_REPLACED_LINE =
  "Remote sign-out was skipped because the token's issuer is unknown. The sign-in may still work until it expires. The credentials file now belongs to a different sign-in and was left in place.";
export const LOGOUT_NOT_SIGNED_IN_LINE = "You're not signed in to Freepi.";

export function logoutStatusLine(result: LogoutResult): string {
  const replaced = result.local === "replaced";
  let line: string;
  if (result.remote === "revoked") {
    line = replaced ? LOGOUT_DONE_REPLACED_LINE : LOGOUT_DONE_LINE;
  } else if (result.remote === "issuer-mismatch") {
    line = replaced ? LOGOUT_OTHER_SERVER_REPLACED_LINE : LOGOUT_OTHER_SERVER_LINE;
  } else if (result.remote === "issuer-unknown") {
    line = replaced ? LOGOUT_UNKNOWN_ISSUER_REPLACED_LINE : LOGOUT_UNKNOWN_ISSUER_LINE;
  } else if (result.remote === "failed") {
    line = replaced ? LOGOUT_LOCAL_REPLACED_LINE : LOGOUT_LOCAL_ONLY_LINE;
  } else {
    line = replaced ? LOGOUT_DONE_REPLACED_LINE : LOGOUT_DONE_LINE;
  }
  return line;
}

/**
 * Pi's /logout calls InteractiveMode.showOAuthSelector("logout"), which only edits pi's auth.json.
 * Replace it: revoke this session's own JWT server-side (same code as `free-pi-cli logout`), then
 * exit the TUI. Exiting is the smallest safe option: SessionAuth can only go guest -> signed in, and
 * the running session holds the old JWT, so a clean restart is the only way to get a consistent
 * signed-out state.
 */
export function installLogoutHandler(
  mode: object,
  opts: {
    credentialsPath?: string;
    /** Server origin for the remote revoke (POST /auth/logout-all). Omit for a purely local sign-out. */
    baseUrl?: string;
    fetchImpl?: typeof fetch;
    isGuest?: () => boolean;
    /** The active sign-in and issuer from the running TUI. */
    getCredentials?: () => StoredCredentials;
    /** Injected in tests; defaults to printing the line when the process exits. */
    printAtExit?: (line: string) => void;
  },
): void {
  // Fullscreen mode restores the previous screen on exit and drops chat status lines, so also
  // print the confirmation to stdout from the process "exit" event, after the TUI has stopped.
  const printAtExit =
    opts.printAtExit ?? ((line: string) => void process.once("exit", () => process.stdout.write(`${line}\n`)));
  const m = mode as LoginMode & { shutdown(): Promise<void> | void };
  (mode as { showOAuthSelector: unknown }).showOAuthSelector = async () => {
    // A guest's stored token is an anonymous trial token, not a sign-in; leave it alone.
    if (!opts.credentialsPath || opts.isGuest?.()) {
      m.showStatus(LOGOUT_NOT_SIGNED_IN_LINE);
      return;
    }
    // pi does not await this handler: never reject, or the rejection kills the process with code 1.
    try {
      let result: LogoutResult;
      try {
        result = await runLogout({
          credentialsPath: opts.credentialsPath,
          baseUrl: opts.baseUrl,
          fetchImpl: opts.fetchImpl,
          loadCredentials,
          clearJwt,
          log: () => {},
          activeCredentials: opts.getCredentials?.(),
        });
      } catch (err) {
        const reason = err instanceof Error && err.message ? err.message : "unknown error";
        m.showError(`Couldn't sign out: ${reason}. Try: free-pi-cli logout`);
        return;
      }
      if (result.local === "failed") {
        // The token may still be on disk — stay running so the user sees the error and can retry.
        m.showError(
          `Couldn't sign out: ${(result.localError ?? "couldn't remove the stored credentials").replace(/\.$/, "")}. Try: free-pi-cli logout`,
        );
        return;
      }
      const line = logoutStatusLine(result);
      m.showStatus(line);
      printAtExit(line);
      await m.shutdown();
    } catch {
      // shutdown failure after a successful sign-out: nothing useful left to report.
    }
  };
}

// ---- /rename ----------------------------------------------------------------

/** Longest session name /rename accepts. */
export const RENAME_MAX = 120;

/**
 * Rename the current session; the name shows in the /resume picker and the
 * launch resume offer. pi's built-in /name does the same thing — this is the
 * verb people guess. Never throws.
 */
export function renameSession(
  pi: Pick<ExtensionAPI, "setSessionName" | "getSessionName">,
  args: string,
  ctx: NotifyContext,
): void {
  const name = args.trim();
  if (!name) {
    const current = pi.getSessionName();
    if (current) ctx.ui.notify(`Session name: ${current}`, "info");
    else ctx.ui.notify("Usage: /rename <name>", "warning");
    return;
  }
  if ([...name].length > RENAME_MAX) {
    ctx.ui.notify(`Session names are limited to ${RENAME_MAX} characters.`, "error");
    return;
  }
  pi.setSessionName(name);
  ctx.ui.notify(
    `Session name set: ${pi.getSessionName() ?? name}. If you have not sent a message yet, the name is saved with your first message.`,
    "info",
  );
}

// ---- extension ------------------------------------------------------------

/** Wall copy: the guest can't continue as a guest. guest_unavailable also fires for a model guests can't use, so its line doesn't say the trial is used up. */
const GUEST_WALL_LINE = "Your guest trial is used up. Opening sign-in in your browser…";
const GUEST_BUSY_LINE = "Guest access is busy right now. Opening sign-in in your browser…";
const GUEST_UNAVAILABLE_LINE = "Sign in to keep going. Opening your browser…";

/**
 * Starts sign-in with the reward line. Two triggers:
 *  - the agent finished a task: agent_end whose last assistant message ended
 *    with a plain "stop" (not tool use, abort or error). Fires at most once per
 *    process, whether or not the attempt succeeds.
 *  - a guest wall: a failed turn whose envelope code is guest_allowance or
 *    guest_unavailable, or that carries prompt "github_signin" (hourly_ceiling).
 *    Retries after an attempt that timed out, was denied or failed; never runs
 *    two attempts at once and stops for good after a successful sign-in.
 * Intermediate turns (tool use), Escape, and other errors never trigger it.
 */
export function createGuestLoginExtension(opts: CreateCommandsOptions): InlineExtension {
  /** Any attempt has been made (gates the after-first-task auto-start). */
  let started = false;
  let inFlight = false;
  let signedIn = false;
  let nearWallWarned = false;
  const start = (ctx: unknown, line?: string) => {
    started = true;
    inFlight = true;
    const variant = resolveHandoffVariant(opts);
    const lead = line ?? (isHandoffTreatment(variant) ? LOGIN_VALUE_LINE : LOGIN_REWARD_LINE);
    void runLogin(opts, ctx as NotifyContext, lead)
      .then((ok) => {
        signedIn = ok;
      })
      .catch(() => {})
      .finally(() => {
        inFlight = false;
      });
  };
  return {
    name: "free-pi-guest-login",
    factory(pi: ExtensionAPI) {
      pi.on("turn_end", (event, ctx) => {
        if (!opts.isGuest?.()) return;
        const msg = event.message as { stopReason?: string; errorMessage?: unknown } | undefined;
        const envelope = msg?.stopReason === "error" ? parseErrorEnvelope(rawErrorMessage(msg)) : undefined;
        if (
          envelope &&
          (envelope.code === "guest_allowance" ||
            envelope.code === "guest_unavailable" ||
            envelope.prompt === "github_signin")
        ) {
          if (!inFlight && !signedIn) {
            const busy = envelope.code === "guest_allowance" && (envelope.remaining_credits_today ?? 0) > 0;
            start(
              ctx,
              envelope.code === "guest_unavailable" ? GUEST_UNAVAILABLE_LINE : busy ? GUEST_BUSY_LINE : GUEST_WALL_LINE,
            );
          }
          return;
        }
        if (started || nearWallWarned || !isHandoffTreatment(resolveHandoffVariant(opts))) return;
        if (msg?.stopReason === "error") return;
        void Promise.resolve(opts.getToken())
          .then((jwt) => fetchMe(opts.baseUrl, jwt))
          .then((me) => {
            if (nearWallWarned || started || !me?.guest_near_wall) return;
            nearWallWarned = true;
            (ctx as NotifyContext).ui.notify(GUEST_NEAR_WALL_LINE, "warning");
          })
          .catch(() => {});
      });
      pi.on("agent_end", (event, ctx) => {
        if (!opts.isGuest?.() || started) return;
        const last = [...(event.messages as Array<{ role?: string; stopReason?: string }>)]
          .reverse()
          .find((m) => m.role === "assistant");
        if (last?.stopReason !== "stop") return;
        start(ctx);
      });
    },
  };
}

const roundTokens = (n: number) => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));

/** Mid-conversation switch to a paid model: the whole conversation is re-sent to it, uncached. Free models get no notice here:
 * big-turn.ts already prints a one-line notice on the first send after a switch, and free_unlimited costs the user nothing. */
function switchContextNotice(
  ev: { model?: { provider?: string; id?: string; name?: string }; previousModel?: { provider?: string; id?: string } },
  ctx: {
    getContextUsage?: () => { tokens?: number | null } | undefined;
    ui: { notify(m: string, t?: "info" | "warning" | "error"): void };
  },
): void {
  const { model, previousModel } = ev;
  if (!model?.id || (previousModel && previousModel.provider === model.provider && previousModel.id === model.id))
    return;
  const tokens = ctx.getContextUsage?.()?.tokens ?? 0;
  if (tokens < 2000) return;
  const entry = pickerEntry(model.provider ?? "", model.id);
  const x = entry?.usage_x == null ? NaN : Number(entry.usage_x);
  if (!entry || !(entry.access === "premium_only" || x > 1)) return;
  const name = entry.display_name ?? model.name ?? model.id;
  ctx.ui.notify(
    `Switching models sends this whole conversation (about ${roundTokens(tokens)} tokens) to ${name} again with your next message. The new model can't reuse the previous model's cache, so it is charged in full.` +
      `${Number.isFinite(x) ? ` ${name} uses ~${entry.usage_x}x the credits, and every message re-sends the whole conversation, so long sessions use credits quickly.` : ""} To start fresh, use /new.`,
    "warning",
  );
}

export function createFreePiCommandsExtension(opts: CreateCommandsOptions): InlineExtension {
  return {
    name: "free-pi-commands",
    factory(pi: ExtensionAPI) {
      const btwState = createBtwState();
      pi.on("session_start", () => {
        btwState.history.length = 0;
      });
      // /quit is a pi built-in; /exit runs the same graceful shutdown (session_shutdown, saved session).
      pi.registerCommand("exit", {
        description: "Quit Freepi (same as /quit).",
        handler: async (_args, ctx) => {
          // ctx.shutdown() waits for the turn to settle; /quit does not. Abort a live turn so /exit is as prompt.
          if (!ctx.isIdle()) ctx.abort();
          ctx.shutdown();
        },
      });
      // Conversations with turns on the user's own key (BYO): never send their text to a Freepi model for
      // /compact, /tree summaries, or a resumed prompt without an explicit confirmation.
      const branchOf = (ctx: { sessionManager: { getBranch(): unknown[] } }): unknown[] => {
        try {
          return ctx.sessionManager.getBranch();
        } catch {
          return [];
        }
      };
      const isFreePi = (model?: { provider?: string }): boolean =>
        model?.provider === PROVIDER_NAME || model?.provider === DEFENSE_PROVIDER_NAME;
      const confirmPrivateSend = async (
        ctx: {
          model?: { provider?: string };
          sessionManager: { getBranch(): unknown[] };
          ui: { confirm?: (title: string, message: string) => Promise<boolean> };
        },
        what: string,
      ): Promise<boolean> => {
        if (!isFreePi(ctx.model)) return true;
        const branch = branchOf(ctx);
        if (privateMessageIndexes(branch as never).size === 0) return true;
        const confirm = ctx.ui?.confirm;
        if (typeof confirm !== "function") return false;
        return Boolean(
          await confirm(
            "Send own-key conversation to Freepi?",
            `This conversation has turns on your own key. ${what} on a Freepi model sends them to Freepi.`,
          ),
        );
      };
      pi.on("input", async (event, ctx) => {
        const e = event as { source?: string; text?: string };
        const typed = (e.text ?? "").trimStart();
        if (e.source === "extension") {
          const branch = branchOf(ctx);
          if (!isFreePi(ctx.model) || privateMessageIndexes(branch as never).size === 0)
            return { action: "continue" as const };
          ctx.ui.notify(
            "A Remote or Hive prompt was not sent: this conversation has turns on your own key, and sending them to Freepi needs your OK. Send a message here and answer Yes, or pick your model with /model.",
            "warning",
          );
          return { action: "handled" as const };
        }
        if (typed.startsWith("/") && !typed.startsWith("/skill:")) return { action: "continue" as const };
        if (await confirmPrivateSend(ctx, "Sending your message")) return { action: "continue" as const };
        if (e.text) ctx.ui.setEditorText(e.text);
        ctx.ui.notify(
          "Not sent. This conversation has turns on your own key. Pick that model again with /model, or send again and answer Yes to continue on Freepi.",
          "info",
        );
        return { action: "handled" as const };
      });
      pi.on("session_before_compact", async (_event, ctx) => {
        if (await confirmPrivateSend(ctx, "Compacting")) return undefined;
        ctx.ui.notify(
          "Not compacted. This conversation has turns on your own key; compacting on a Freepi model would send them to Freepi.",
          "info",
        );
        return { cancel: true };
      });
      let summaryFromPrivate = false;
      pi.on("session_before_tree", async (event, ctx) => {
        const prep = (
          event as { preparation?: { userWantsSummary?: boolean; entriesToSummarize?: Array<{ id?: string }> } }
        ).preparation;
        if (!prep?.userWantsSummary) return undefined;
        const old = branchOf(ctx) as Array<{ id?: string }>;
        const privateIds = new Set(
          [...privateMessageIndexes(old as never)].map((i) => old[i]?.id).filter((id): id is string => Boolean(id)),
        );
        summaryFromPrivate = (prep.entriesToSummarize ?? []).some((e) => e.id !== undefined && privateIds.has(e.id));
        if (await confirmPrivateSend(ctx, "Summarizing the branch")) return undefined;
        summaryFromPrivate = false;
        ctx.ui.notify(
          "Not summarized. This conversation has turns on your own key; a summary on a Freepi model would send them to Freepi.",
          "info",
        );
        return { cancel: true };
      });
      pi.on("session_tree", (event) => {
        const summary = (event as { summaryEntry?: { id?: string } }).summaryEntry;
        if (summaryFromPrivate && summary?.id) pi.appendEntry(BYO_SUMMARY_ENTRY, { summaryId: summary.id });
        summaryFromPrivate = false;
      });
      pi.registerCommand("close-other-session", {
        description: "Clear your other running Freepi session (use if a previous one is stuck).",
        handler: (_args, ctx) => closeOtherSession(opts, ctx),
      });
      // /login is a pi built-in, so pi would skip an extension command of that name (and warn at startup).
      // /model is a pi built-in (the picker). We cannot replace it; model_select
      // fires after a pick so treatment users still see remaining credits there.
      pi.on("model_select", (event, ctx) => {
        const ev = event as {
          model?: { provider?: string; id?: string; name?: string };
          previousModel?: { provider?: string; id?: string };
        };
        switchContextNotice(ev, ctx);
        notifyAllowance(ctx);
      });
      pi.registerCommand("clear", {
        description: "Clear the conversation and start a fresh session (alias for /new).",
        handler: async (_args, ctx) => {
          await ctx.newSession({
            withSession: async (c) => {
              c.ui.notify("Started a fresh session.", "info");
            },
          });
        },
      });
      pi.registerCommand("rename", {
        description: "Name this session — the name shows in /resume and the launch resume offer.",
        handler: async (args, ctx) => renameSession(pi, args, ctx),
      });
      pi.registerCommand("btw", {
        description: BTW_DESCRIPTION,
        handler: async (args, ctx) => {
          const question = args.trim();
          if (question && ctx.model) {
            if (opts.savedCredits) {
              let result: SavedCreditsCheck;
              try {
                result = await opts.savedCredits.check({
                  model: ctx.model,
                  select: (title, options) => ctx.ui.select(title, options),
                });
              } catch {
                result = { decision: "send" };
              }
              if (result.decision !== "send") {
                if (result.savedAlways === false) ctx.ui.notify(AUTO_SAVE_FAILED_NOTIFY, "error");
                else ctx.ui.notify(NOT_SENT_NOTIFY, "info");
                return;
              }
              if (result.savedAlways === true) ctx.ui.notify(AUTO_NOTIFY, "info");
              else if (result.savedAlways === false) ctx.ui.notify(AUTO_SAVE_FAILED_NOTIFY, "error");
            }
            if (opts.bigTurn) {
              const handled = await checkBigTurnInput(opts.bigTurn, opts.freeModels, pi, ctx, question);
              if (handled) return;
            }
          }
          return handleBtwCommand(args, ctx, btwState, {
            getToken: () => opts.getToken(),
            onAnswered: async () => {
              try {
                const me = await fetchMe(opts.baseUrl, await opts.getToken());
                if (me) updateAllowanceCache(me as unknown as Parameters<typeof updateAllowanceCache>[0]);
              } catch {
                // allowance refresh is best-effort
              }
            },
          });
        },
      });
      pi.registerCommand("usage", {
        description: "Show your allowance and credits.",
        handler: (_args, ctx) => showUsage(opts, ctx),
      });
      pi.registerCommand("status", {
        description: "Show Freepi service status.",
        handler: async (_args, ctx) => {
          const status = await fetchStatusText(opts.baseUrl, opts.fetchImpl);
          ctx.ui.notify(status.text, status.ok ? "info" : "error");
        },
      });
      if (opts.spendMode) {
        const spendMode = opts.spendMode;
        pi.registerCommand("spend-bonus-credits", {
          description: "Control whether saved credits are spent without asking (ask | auto).",
          handler: async (args, ctx) => {
            const arg = args.trim().toLowerCase();
            if (!arg) {
              let auto = false;
              try {
                auto = spendMode.read();
              } catch {
                // unreadable config means ask
              }
              ctx.ui.notify(
                auto
                  ? "Saved credits are used without asking. Run /spend-bonus-credits ask to turn the question back on."
                  : "Saved credits ask before spending. Run /spend-bonus-credits auto to use them without asking.",
                "info",
              );
              return;
            }
            if (arg !== "ask" && arg !== "auto") {
              ctx.ui.notify("Usage: /spend-bonus-credits ask|auto", "warning");
              return;
            }
            let ok = false;
            try {
              ok = spendMode.write(arg === "auto") === true;
            } catch {
              ok = false;
            }
            ctx.ui.notify(
              ok
                ? arg === "auto"
                  ? AUTO_NOTIFY
                  : "Saved credits will ask before spending again."
                : AUTO_SAVE_FAILED_NOTIFY,
              ok ? "info" : "error",
            );
          },
        });
      }
      // /secret-shield was removed with Secret Shield: catch it before pi sends it to the model as text.
      pi.on("input", (event, ctx) => {
        const e = event as { source?: string; text?: string };
        if (e.source === "extension") return { action: "continue" as const };
        const text = (e.text ?? "").trimStart();
        if (text === "/secret-shield" || text.startsWith("/secret-shield ")) {
          ctx.ui.notify(SECRET_SHIELD_REMOVED_COMMAND_MESSAGE, "warning");
          return { action: "handled" as const };
        }
        const name = /^\/([^\s]+)/.exec(text)?.[1];
        if (name && REMOVED_SLASH_COMMANDS.has(name)) {
          ctx.ui.notify(removedSlashCommandMessage(name), "warning");
          return { action: "handled" as const };
        }
        return { action: "continue" as const };
      });
      if (opts.savedCredits) {
        const guard = opts.savedCredits;
        // Registered before the big-turn input handler (pi runs handlers in registration order, and "handled"
        // short-circuits): a message declined here is never also asked about its size.
        pi.on("input", async (event, ctx) => {
          const e = event as { source?: string; text?: string; streamingBehavior?: string };
          const text = e.text ?? "";
          // Same skips as the big-turn handler: prompts injected by an extension (nobody at the screen), empty text,
          // commands. A message queued while a run streams (streamingBehavior set) is also never gated: the ads
          // handler is registered before this one and already used its text as ad context, so "Not sent" would be a
          // lie — and two queued messages would fight over pi's one selector slot. Known limit: only a message that
          // starts a run is asked about.
          if (
            e.streamingBehavior ||
            e.source === "extension" ||
            !text.trim() ||
            (text.trimStart().startsWith("/") && !text.trimStart().startsWith("/skill:"))
          )
            return { action: "continue" as const };
          let result: SavedCreditsCheck;
          try {
            result = await guard.check({ model: ctx.model, select: (title, options) => ctx.ui.select(title, options) });
          } catch {
            return { action: "continue" as const }; // the guard's own failure must never block a turn
          }
          if (result.decision === "send") {
            if (result.savedAlways === true) ctx.ui.notify(AUTO_NOTIFY, "info");
            else if (result.savedAlways === false) ctx.ui.notify(AUTO_SAVE_FAILED_NOTIFY, "error");
            return { action: "continue" as const };
          }
          try {
            ctx.ui.setEditorText(text);
            ctx.ui.notify(NOT_SENT_NOTIFY, "info");
          } catch {
            // A failed editor restore or notice must not send a declined message either.
          }
          return { action: "handled" as const };
        });
      }
      if (opts.bigTurn) {
        const guard = opts.bigTurn;
        pi.on("session_compact", (_event, ctx) => {
          guard.resetLongContext?.(ctx.sessionManager.getSessionId());
        });
        pi.on("input", async (event, ctx) => {
          const e = event as { source?: string; text?: string; streamingBehavior?: string };
          const text = e.text ?? "";
          if (e.source === "extension" || !text.trim()) return { action: "continue" as const };
          const skillInput = text.trimStart().startsWith("/skill:");
          if (text.trimStart().startsWith("/")) {
            if (!skillInput || (opts.deferSkillBigTurn && !e.streamingBehavior)) return { action: "continue" as const };
          }
          const handled = await checkBigTurnInput(guard, opts.freeModels, pi, ctx, text);
          return { action: handled ? ("handled" as const) : ("continue" as const) };
        });
      }
    },
  };
}
