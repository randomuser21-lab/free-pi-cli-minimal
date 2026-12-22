// pi extension entry point (U7). this extension registers only
// lifecycle/UI hooks (session_start, turn_end, session_shutdown). Ad content
// is rendered in the terminal through ctx.ui.setWidget.
import type { ExtensionAPI, ExtensionContext, InlineExtension } from "@earendil-works/pi-coding-agent";
import type { MeResponse } from "@freepi/shared/api";
import { AD_CONTEXT_HEADER, AD_CONTEXT_OPT_OUT, AD_TOKEN_HEADER } from "@freepi/shared/constants";
import type { AdsDeps, AdTrigger } from "./api";
import { BYO_INPUT_ENTRY, byoInputData, fetchMe, latestPairIsPrivate } from "./api";
import { createBannerRenderer } from "./banner";
import { isByoModel, isFreePiRequest } from "./byo";
import { loadConfig } from "./config";
import { createInlineRenderer } from "./inline";
import { renderMeter } from "./meter";
import type { AdScreen } from "./screen";
import {
  createTurnHeaderExtension,
  currentTurnId,
  setByoRun,
  startTurn,
  TURN_HEADER,
  takeRenderedAdToken,
} from "./turn";

export { BYO_INPUT_ENTRY, BYO_SUMMARY_ENTRY, latestPairIsPrivate, privateMessageIndexes } from "./api";
export { BYO_PROVIDER_IDS, freePiRequestScope, isByoModel, isByoProvider, isFreePiRequest } from "./byo";
export { createTurnHeaderExtension };

/** Owner decision 2026-11-11: ads are requested only when a person sends a message (plus the launch ad). */
export interface CreateAdsExtensionOptions {
  baseUrl: string;
  /** Reads the current JWT from the cli's credential store. May be async. */
  getToken: () => string | Promise<string>;
  sessionId: string;
  /** CLI version, sent as x-client-version on /ads/next. */
  clientVersion?: string;
  fetchImpl?: typeof fetch;
  /** Base64url Gravity context for the /ads/next header; undefined result = header omitted. */
  getGravityContext?: () => string | undefined;
  /** Optional lazy loader: awaited before the first /ads/next request when the Gravity SDK is deferred. */
  waitForGravityContext?: () => Promise<void> | void;
  /** Set only when the user accepted the current consent; enables sending the latest user+assistant text on /ads/next. */
  adContext?: AdsDeps["adContext"];
  /** Mirrors the currently-shown banner ad's click URL to the caller;
   * undefined when no ad is shown. */
  onBannerAd?: (clickUrl: string | undefined) => void;
  /** Forwards each successful GET /me to the CLI allowance cache. */
  onMe?: AdsDeps["onMe"];
  /** A recent GET /me body from startup, if any. The first session_start meter render uses it instead of fetching /me again. */
  initialMe?: () => MeResponse | undefined;
  /**
   * Receives a function that re-polls GET /me and redraws the footer meter now (set at
   * session_start). The CLI calls it right after /login so a new account's credits show at once.
   */
  registerMeterRefresh?: (refresh: () => Promise<void>) => void;
  /**
   * Tool names that use something free-pi serves (server tools). On a turn whose model is the user's own key, the first
   * call to one of these starts the ad fetch for that turn. Without them, a BYO-only turn never fetches.
   */
  freePiTools?: readonly string[];
  /** Called once per run (a user message, its queued follow-ups and retries) that ran only on the user's own key. Provider id only. */
  onByoTurn?: (provider: string) => void;
}

/** Init function the cli calls with baseUrl + a token getter, decoupled from any credential-store detail. */
/** What a free-pi tool is, in the words of the "ads are on" notice. */
const TOOL_WORDS: Record<string, string> = {
  web_search: "Freepi web search",
  docs_lookup: "Freepi docs lookup",
  find_skill: "Freepi skill lookup",
};
const toolDescription = (name: string): string => TOOL_WORDS[name] ?? "a Freepi tool";

export function createAdsExtension(opts: CreateAdsExtensionOptions): InlineExtension & { toolGate: InlineExtension } {
  const deps: AdsDeps = {
    baseUrl: opts.baseUrl,
    getToken: opts.getToken,
    sessionId: opts.sessionId,
    clientVersion: opts.clientVersion,
    fetchImpl: opts.fetchImpl,
    getGravityContext: opts.getGravityContext,
    waitForGravityContext: opts.waitForGravityContext,
    adContext: opts.adContext,
    onMe: opts.onMe,
  };
  const config = loadConfig();
  const branchOf = (ctx: ExtensionContext | undefined) => {
    try {
      return (ctx?.sessionManager.getBranch() ?? []) as never[];
    } catch {
      return [];
    }
  };

  let onToolAllowed: ((toolName: string, ctx: ExtensionContext) => void) | undefined;
  return {
    /**
     * Register LAST among the session's extensions. pi stops at the first tool_call handler that blocks, so this one sees only calls
     * that every guard (tool guard, ...) let through. pi's tool_execution_start fires before the guards, so it cannot be used.
     */
    toolGate: {
      name: "free-pi-ads-tool-gate",
      factory(pi: ExtensionAPI) {
        pi.on("tool_call", (event, ctx) => {
          onToolAllowed?.((event as { toolName: string }).toolName, ctx);
          return undefined;
        });
      },
    },
    name: "free-pi-ads",
    factory(pi: ExtensionAPI) {
      let stopped = false;
      let meterGeneration = 0;
      let meterTail: Promise<void> = Promise.resolve();
      let meRequestSeq = 0;
      let lastAppliedMeSeq = 0;
      // Only the newest response for the same account updates the shared allowance cache: two
      // overlapping /me calls can arrive out of order, and a guest response must not overwrite a login.
      const applyMe = (me: MeResponse, seq: number, tokenAtStart: string | undefined) => {
        const apply = (currentToken: string | undefined) => {
          if (stopped || seq <= lastAppliedMeSeq || currentToken !== tokenAtStart) return;
          lastAppliedMeSeq = seq;
          try {
            opts.onMe?.(me);
          } catch {
            // cache update must never break the meter
          }
        };
        let current: string | Promise<string> | undefined;
        try {
          current = deps.getToken();
        } catch {
          current = undefined;
        }
        if (typeof current === "string" || current === undefined) apply(current);
        else
          void Promise.resolve(current)
            .catch(() => undefined)
            .then((token) => apply(token));
      };
      const refreshMeter = (ctx: ExtensionContext, generation = meterGeneration): Promise<void> => {
        if (stopped || generation !== meterGeneration) return Promise.resolve();
        // Start the request now, but never hold the turn; render in request order when it lands.
        const seq = ++meRequestSeq;
        const tokenAtStart = Promise.resolve()
          .then(() => deps.getToken())
          .catch(() => undefined);
        const fetched = tokenAtStart.then((token) => fetchMe(deps, { onMe: (me) => applyMe(me, seq, token) }));
        const run = meterTail
          .then(async () => {
            const me = await fetched;
            if (!stopped && generation === meterGeneration) await renderMeter(deps, ctx, { prefetched: { me } });
          })
          .catch(() => {});
        meterTail = run;
        return run;
      };
      const screen: AdScreen = {};
      const banner = createBannerRenderer({ onBannerAd: opts.onBannerAd, isActive: () => !stopped, screen });
      const inline = createInlineRenderer(screen);
      // Cadence: one /ads/next request per new user message (Gravity: "call this for each user query"), never awaited by the model
      // call. No idle timer, no inline-card request, and no refresh during a run. The launch ad is the first message's ad.
      let launchTurnUnused = false;
      let launchToken: string | undefined;
      let launchAt = 0;
      let launchAdPromise: Promise<void> | undefined;
      // The current run (from a user message until pi settles: queued follow-ups and retries included) started on the user's own key.
      // `escalated`: it has since used something free-pi serves, so it shows an ad.
      let byoRun: { provider?: string; escalated: boolean } | undefined;
      const renderBanner = async (ctx: ExtensionContext, trigger: AdTrigger, prompt?: string, noContext = false) => {
        if (stopped) return;
        // The response paints only while it still belongs to the turn that asked for it and that turn still shows ads.
        const turn = currentTurnId();
        const isCurrent = () => currentTurnId() === turn && !(byoRun && !byoRun.escalated);
        await banner.render(deps, ctx, config, trigger, prompt, { noContext, isCurrent });
      };

      // Every free-pi model request of this session carries the current turn's id. isFreePiRequest() is true only for a request that
      // goes to free-pi's own API (set per request by the CLI's model-runtime wrapper), never from the selected model: a BYO run that
      // sends any request to free-pi (a model switch, a retry) becomes an ad run, and our turn id never goes elsewhere.
      pi.on("before_provider_headers", (event, ctx) => {
        if (!isFreePiRequest()) return;
        escalate(ctx, "a Freepi model");
        const id = currentTurnId();
        if (id) event.headers[TURN_HEADER] = id;
        const adToken = takeRenderedAdToken();
        if (adToken) event.headers[AD_TOKEN_HEADER] = adToken;
        // The server keeps each completion's latest user/assistant pair for later ads (and inline ads use it): not when that pair, or
        // the run, is on the user's own key.
        if (byoRun || latestPairIsPrivate(branchOf(ctx))) event.headers[AD_CONTEXT_HEADER] = AD_CONTEXT_OPT_OUT;
      });
      // The run used something free-pi serves: it shows an ad from here. No conversation text is sent as its context.
      // Said once per session: the first time a turn on the user's key brings the ad back, say what brought it.
      let explained = false;
      const escalate = (ctx: ExtensionContext, what: string) => {
        if (!byoRun || byoRun.escalated) return;
        byoRun.escalated = true;
        startTurn();
        void renderBanner(ctx, "user_message", undefined, true);
        if (explained) return;
        explained = true;
        try {
          ctx.ui.notify(`Ads are on for this turn: it used ${what}.`, "info");
        } catch {
          // no UI (print mode)
        }
      };

      pi.on("session_start", async (_event, ctx) => {
        stopped = false;
        meterGeneration += 1;
        meterTail = Promise.resolve();
        const generation = meterGeneration;
        explained = false;
        inline.reset(ctx);
        startTurn();
        launchTurnUnused = true;
        launchAt = Date.now();
        launchToken = await Promise.resolve(deps.getToken()).catch(() => undefined);

        opts.registerMeterRefresh?.(() => refreshMeter(ctx, generation));
        let initialMe: MeResponse | undefined;
        try {
          initialMe = opts.initialMe?.();
        } catch {
          // a broken startup snapshot falls back to /me
        }
        if (initialMe) {
          meterTail = meterTail
            .then(async () => {
              if (!stopped && generation === meterGeneration) await renderMeter(deps, ctx, { me: initialMe });
            })
            .catch(() => {});
        } else {
          void refreshMeter(ctx, generation);
        }
        // Not awaited: launch network (Gravity can take seconds) must not delay the TUI or MCP setup.
        launchAdPromise = renderBanner(ctx, "launch").catch(() => {});
      });

      // A run started by a user message (not a tool-result continuation, which is the same run).
      // The launch ad covers the first message only while it is still that account's and still fresh (a /login after the guest
      // start, or a long wait before the first prompt, means the first message needs its own request).
      const LAUNCH_AD_MAX_AGE_MS = 60 * 60_000;
      const LAUNCH_AD_WAIT_MS = 1_500;
      const settleRun = () => {
        if (byoRun && !byoRun.escalated && byoRun.provider) {
          try {
            opts.onByoTurn?.(byoRun.provider);
          } catch {
            // telemetry must never break settling
          }
        }
        byoRun = undefined;
        setByoRun(false);
      };
      const newMessage = async (ctx: ExtensionContext, prompt: string | undefined, queued: boolean) => {
        const suppressAds = isByoModel(ctx.model);
        // Durable, at input time: this message was sent on the user's own key, so it is never ad context,
        // even after a kill and /resume before any reply (api.ts privateMessageIndexes).
        if (suppressAds) pi.appendEntry(BYO_INPUT_ENTRY, byoInputData(prompt ?? ""));
        if (queued) {
          // A message typed during a run joins that run. On the user's key, it fetches nothing;
          // otherwise one ad per user message, as before.
          if (suppressAds || byoRun) return;
        } else {
          settleRun(); // a new run starts only after the previous one is over
        }
        if (!queued && suppressAds) {
          // A run on the user's own key: no /ads/next, no banner. The launch ad is spent so the next free-pi message asks for its own.
          byoRun = { provider: ctx.model?.provider, escalated: false };
          setByoRun(true);
          launchTurnUnused = false;
          startTurn(); // drops any ad response still in flight for the previous run
          screen.clearBanner?.();
          screen.clearInline?.();
          return;
        }
        if (launchTurnUnused) {
          launchTurnUnused = false;
          const pending = launchAdPromise;
          launchAdPromise = undefined;
          let settled = pending === undefined;
          if (pending) {
            let timer: ReturnType<typeof setTimeout> | undefined;
            await Promise.race([
              pending.then(() => {
                settled = true;
              }),
              new Promise<void>((resolve) => {
                timer = setTimeout(resolve, LAUNCH_AD_WAIT_MS);
                timer.unref?.();
              }),
            ]);
            if (timer) clearTimeout(timer);
          }
          if (settled) {
            const token = await Promise.resolve(deps.getToken()).catch(() => undefined);
            if (token === launchToken && Date.now() - launchAt < LAUNCH_AD_MAX_AGE_MS) return;
          } else {
            // The slow launch ad's response is now stale: invalidate its turn so its token is never
            // attached to a later request, and let the first message proceed without waiting longer.
            startTurn();
            return;
          }
        }
        startTurn();
        // Not awaited: a slow /ads/next (Gravity can take seconds) must not hold up the model call.
        void renderBanner(ctx, "user_message", prompt);
      };
      pi.on("before_agent_start", async (event, ctx) => {
        if ((event as { messageType?: string }).messageType !== "user") return;
        await newMessage(ctx, (event as { prompt?: string }).prompt, false);
      });
      // A message typed while a run is active (steer or follow-up) is queued by pi without a new run start; it is still a user message.
      pi.on("input", (event, ctx) => {
        const e = event as { streamingBehavior?: string; source?: string; text?: string };
        if (e.streamingBehavior && e.source !== "extension")
          return newMessage(ctx, e.text, true).then(() => ({ action: "continue" as const }));
        return { action: "continue" as const };
      });

      // A BYO run becomes an ad run when a free-pi tool call has passed every guard (the toolGate extension below calls
      // this; it is registered after the guards). The user's prompt is not sent as ad context.
      onToolAllowed = (toolName, ctx) => {
        if (opts.freePiTools?.includes(toolName)) escalate(ctx, toolDescription(toolName));
      };
      // A run's BYO state settles after pi's retries and compaction (which come after agent_end).
      pi.on("agent_settled", () => settleRun());

      pi.on("turn_end", (_event, ctx) => {
        // Not awaited: a slow /me must not hold up the agent's next step.
        void refreshMeter(ctx);
      });

      pi.on("session_shutdown", () => {
        stopped = true;
        meterGeneration += 1;
      });
    },
  };
}
