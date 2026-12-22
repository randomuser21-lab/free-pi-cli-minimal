import { closeSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  type CreateAgentSessionRuntimeFactory,
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  createCodemodeExtension,
  createMcpExtension,
  createToolSearchExtension,
  type ExtensionAPI,
  type InlineExtension,
  InteractiveMode,
  initTheme,
  SessionManager,
  SettingsManager,
  UserMessageComponent,
} from "@earendil-works/pi-coding-agent";
import { Spacer, visibleWidth } from "@earendil-works/pi-tui";
import { createAdsExtension, isFreePiRequest } from "@freepi/pi-ads";
import type { ExperimentVariant, MeResponse } from "@freepi/shared";
import { type ActiveShell, activeShellPromptLine, detectActiveShell } from "./active-shell";
import { agentRulesFor } from "./agent-rules";
import {
  allowanceLine,
  getAllowanceCache,
  installModelAllowanceHandler,
  updateAllowanceCache,
} from "./allowance-counter";
import { BG_TOOL_NAMES } from "./bg-shell";
import { type BigTurnGuard, createBigTurnGuard } from "./big-turn";
import { chatCacheKey, sameKey } from "./chat-cache";
import {
  ASK_USER_TOOL_NAME,
  CHOICE_RULES,
  type ChoiceArm,
  choiceEnabled,
  createChoiceToolExtension,
} from "./choice-tool";
import { readSpendBonusCredits, writeSpendBonusCredits } from "./cli-config";
import {
  checkBigTurnInput,
  createFreePiCommandsExtension,
  createGuestLoginExtension,
  installLoginHandler,
  installLogoutHandler,
} from "./commands";
import { createCompactFallbackExtension } from "./compact-fallback";
import { normalizeOrigin } from "./credentials";
import {
  clearSavedDefaultModel,
  resetSavedGlmDefault,
  DefaultModelStorage,
  isModelPersistenceSuppressed,
  readDefaultModel,
  saveDefaultModelChoice,
  saveDefaultThinkingLevel,
} from "./default-model";
import { createActiveLimitTracker, createErrorNoticeExtension, NO_SERVING_RECOVERY } from "./error-notice";
import { postByoTurn, reportExperiment } from "./experiment-telemetry";
import {
  inputPlaceholderForFolder,
  installBottomPin,
  installCompactUserMessages,
  installEditorPlaceholder,
  installFooterRightAlign,
  installModelStatus,
  installWidthGuard,
} from "./footer-align";
import type { GravityContextGetter } from "./gravity-pixel";
import { createGuestNotesExtension } from "./guest-handoff";
import { createHeaderExtension, FREE_LABEL, freeModelBase } from "./header";
import { ensureManagedToolsBinaries } from "./managed-tools";
import { brandMcpSignIn } from "./mcp-command";
import { seedModelHealthCache } from "./model-health-cache";
import { installModelPicker, orderPicker, setPickerEntries } from "./model-picker";
import { createFreePiModelRuntime } from "./model-runtime";
import { createOutputLimitExtension } from "./output-limit";
import { installPastePolish } from "./paste-polish";
import { getConfigPath, getToolModePath } from "./paths";
import { decideProjectTrustInteractive, projectTrustForCwd } from "./project-trust";
import {
  adOptOutHeaders,
  buildProviderConfig,
  type CatalogModel,
  compactionReserveTokens,
  completionsBaseUrl,
  contextWindowFor,
  DEFENSE_PROVIDER_NAME,
  HTTP_IDLE_TIMEOUT_MS,
  MODEL_ID,
  PROVIDER_NAME,
  SAFE_TOOLS,
  splitCatalogModels,
  webSearchAdHeaders,
} from "./provider";
import { resolveFreePiScope } from "./provider-lock";
import { createReasoningStallExtension } from "./reasoning-stall";
import {
  formatLowAllowanceCard,
  type RefillCardSession,
  reportRefillCardShown,
  suppressCardOnAllowanceMismatch,
} from "./refill-card";
import { patchResumeLine } from "./resume-line";
import { installPiWording, installRetryErrorCollapse, installRetryFailedLine } from "./retry-failed-line";
import { createRtkRewriteExtension } from "./rtk";
import { installSafeUrlOpen } from "./safe-url-open";
import { createSavedCreditsGuard, fetchSavedCreditBalances, type SavedCreditsGuard } from "./saved-credits";
import { createSessionAuth, type SessionAuth } from "./session-auth";
import { installSessionResilience } from "./session-resilience";
import { createSharedMeFetcher, withTimeout } from "./shared-me";
import { createSkillToolExtension, SKILL_TOOL_NAME } from "./skill-tool";
import { detectStackSkills } from "./stack-skills";
import { installMermaidFastPath, installStreamingRenderPatch } from "./stream-perf";
import { createToolAliasesExtension } from "./tool-aliases";
import { createToolGuardExtension } from "./tool-guard";
import { createToolOutcomesExtension } from "./tool-outcomes";
import { installTuiPerfGuards } from "./tui-perf";
import {
  createUltrafastExtension,
  ULTRAFAST_CATALOG_ID,
  ULTRAFAST_LEGACY_PICKER_ID,
  ULTRAFAST_PICKER_ID,
} from "./ultrafast";
import { createUpgradeNoticeExtension } from "./upgrade-notice";
import { CLI_VERSION } from "./version";
import { createWebToolsExtension, DOCS_LOOKUP_TOOL_NAME, WEB_SEARCH_TOOL_NAME } from "./web-tools";

export interface LaunchOptions {
  baseUrl: string;
  jwt: string;
  /** Recorded origin of the server that issued the initial JWT. */
  credentialIssuer?: string;
  agentDir: string;
  session?: string;
  /** Server-reported active model to display (falls back to MODEL_ID). */
  model?: string;
  /** The selectable model catalog from /client-version. When present the
   * picker offers all of them; empty/absent falls back to the single `model`. */
  models?: CatalogModel[];
  /** Base64url Gravity context for the ads extension's /ads/next header; undefined when the pixel is off or not ready. */
  getGravityContext?: (() => string | undefined) & { whenReady?: () => Promise<void> };
  /** Set only after the current consent version was accepted: lets /ads/next carry the latest user+assistant text. */
  adContext?: { redact: (text: string) => string };
  /** True when this process is on a guest-trial JWT. */
  guest?: boolean;
  /**
   * The GET /me body startup already fetched, for `jwt`, at `at` (ms). The TUI's first meter render
   * reuses it once, while it is fresh and the account is unchanged, instead of asking /me again (#1912).
   */
  startupMe?: { me: object; jwt: string; at: number };
  credentialsPath?: string;
  /**
   * Whether the current folder's project resources (.pi/mcp.json, .pi/extensions,
   * .pi/settings.json, .agents/skills) may load. launchPi() decides this before
   * the TUI starts (project-trust.ts). Absent means untrusted: pi's SettingsManager
   * would otherwise default to trusted.
   */
  projectTrusted?: boolean;
  /** Test seam: detailed active shell variant (zsh/bash/posix/wsl). */
  activeShell?: ActiveShell;
  /** First-session refill/return-bonus card. Absent = no card (guests, day 2+). */
  refillCard?: RefillCardSession;
  /** Called on the real TUI shutdown path before process.exit (exit card, telemetry, closing line). */
  onSessionEnd?: (sessionId: string) => void | Promise<void>;
  /** Startup results to show inside the TUI under the header (the TUI clears the screen, so run.ts queues them). */
  startupNotes?: string[];
  /** Shared JWT/guest flag so /login can keep the conversation. */
  sessionAuth?: SessionAuth;
  /** Sticky guest-handoff variant. Missing = control. */
  guestHandoffVariant?: ExperimentVariant;
  /** Premium big-turn warning (big-turn.ts). */
  bigTurn?: BigTurnGuard;
  /** Ask-before-spending-saved-credits gate (saved-credits.ts). */
  savedCredits?: SavedCreditsGuard;
  /** True while the model list is the saved one (startup check failed); read on every check. */
  listIsSaved?: () => boolean;
  /** First message sent in the new session (e.g. a chosen starter prompt). */
  initialMessage?: string;
  /** Server's choice-prompts A/B arm (from /me). Absent = control. */
  choiceArm?: ChoiceArm;
  /** Test seam: stdin/stdout TTY state at launch. Default: read from the process. */
  tty?: { stdin: boolean; stdout: boolean };
  /** Test seam: the CLI config file read for the `choicePrompts:false` off-switch. */
  choiceConfigPath?: string;
  /** Treatment of no_serving_recovery from /client-version. Missing = control. */
  noServingRecovery?: boolean;
}

/** The models to register + scope the picker to: the server catalog when it
 * sent one, else the single active model (back-compat with a plain response). */
function catalogModelsFor(opts: LaunchOptions): CatalogModel[] {
  const main = splitCatalogModels(opts.models ?? []).main;
  if (main.length > 0) return main;
  const id = opts.model || MODEL_ID;
  return [{ id, name: id }];
}

/** The opt-in Defense group: registered under a second provider; pickerScopeFor lists it right under the main models. */
/**
 * Picker name for a model id, from the same two catalogs the picker lists (main and Defense). With `provider`, only free-pi's own
 * providers have a picker name: the same id on another provider (e.g. an OpenRouter model) is not the free-pi model and is never "free".
 */
export function pickerModelName(opts: LaunchOptions, id: string | undefined, provider?: string): string | undefined {
  if (provider !== undefined && provider !== PROVIDER_NAME && provider !== DEFENSE_PROVIDER_NAME) return undefined;
  if (id === ULTRAFAST_PICKER_ID) {
    return opts.models?.find((m) => m.id === ULTRAFAST_CATALOG_ID)?.name ?? ULTRAFAST_PICKER_ID;
  }
  return [...catalogModelsFor(opts), ...defenseModelsFor(opts)].find((m) => m.id === id)?.name;
}

/** Header title for the active model: its picker name. */
export function headerModelName(
  opts: LaunchOptions,
  model: { provider?: string; id?: string } | undefined,
): string | undefined {
  if (!model?.id) return undefined;
  return pickerModelName(opts, model.id, model.provider);
}

function defenseModelsFor(opts: LaunchOptions): CatalogModel[] {
  return splitCatalogModels(opts.models ?? []).defense;
}

/** The completely free models the server is serving (it labels them FREE_LABEL), main section first in the server's order. */
export function freeCatalogModels(opts: LaunchOptions): Array<{ provider: string; id: string; unavailable?: boolean }> {
  const candidates = (opts.models ?? []).filter(
    (m) => m.section !== "private" && (m.access === "free_unlimited" || m.name.includes(FREE_LABEL)),
  );
  const main = candidates.filter((m) => m.section !== "defense");
  const defense = candidates.filter((m) => m.section === "defense");
  return [...main, ...defense].map((m) => ({
    provider: m.section === "defense" ? DEFENSE_PROVIDER_NAME : PROVIDER_NAME,
    id: m.id,
    ...(m.unavailable ? { unavailable: true } : {}),
  }));
}

/** Main-section models usable under the free daily allowance (used for paid-model refusals when no free_unlimited model is listed). */
export function allowanceCatalogModels(
  opts: LaunchOptions,
): Array<{ provider: string; id: string; unavailable?: boolean }> {
  return (opts.models ?? [])
    .filter((m) => m.access === "free" && m.section !== "defense" && m.section !== "private")
    .map((m) => ({ provider: PROVIDER_NAME, id: m.id, ...(m.unavailable ? { unavailable: true } : {}) }));
}

/** Models usable for compaction fallback: free_unlimited first, then any regular free-allowance main model when none is unlimited. */
export function compactFreeModels(opts: LaunchOptions): Array<{ provider: string; id: string }> {
  const unlimited = freeCatalogModels(opts)
    .filter((m) => !m.unavailable)
    .map(({ provider, id }) => ({ provider, id }));
  if (unlimited.length > 0) return unlimited;
  return allowanceCatalogModels(opts)
    .filter((m) => !m.unavailable)
    .map(({ provider, id }) => ({ provider, id }));
}

// The exact, closed set of tool names the shipped distro ever
// legitimately runs — SAFE_TOOLS' built-ins, the registered tools (background
// shell, web search, docs lookup, skill lookup), and pi's `codemode` and
// `tool_search` (2026-10-13, user-added MCP servers). MCP
// tools themselves (`mcp__<server>__<tool>` and the three MCP resource tools)
// are not listed: the user picks those servers, and tool-guard.ts admits them
// by name shape. Used two ways, belt
// and braces (`defaultTools` alone does not block an
// extension-registered tool):
//   1. Passed as `tools` to createAgentSessionFromServices — the SDK's own
//      strict allowlist (docs/settings.md: same mechanism as the CLI's
//      `--tools` flag, "only the listed tool names are enabled").
//   2. Passed to the tool-guard extension, which blocks + reports anything
//      outside this set that still somehow reaches a tool_call event.
export const ALLOWED_TOOL_NAMES: readonly string[] = [
  ...SAFE_TOOLS,
  ...BG_TOOL_NAMES,
  WEB_SEARCH_TOOL_NAME,
  DOCS_LOOKUP_TOOL_NAME,
  SKILL_TOOL_NAME,
  "codemode",
  "tool_search",
];

/** Tools that use something free-pi serves: a turn on the user's own key that calls one of these shows ads (packages/pi-ads). */
export const FREE_PI_SERVER_TOOLS: readonly string[] = [
  WEB_SEARCH_TOOL_NAME,
  DOCS_LOOKUP_TOOL_NAME,
  SKILL_TOOL_NAME,
  ASK_USER_TOOL_NAME,
];

/**
 * The SDK `tools` list: ALLOWED_TOOL_NAMES plus the MCP tool patterns. pi never
 * declares an MCP tool that no entry names or matches, so without these a
 * user server with `"exposure": "direct"` (or a direct `toolExposure`) would
 * have no tools declared. Servers on the default codemode exposure stay
 * undeclared either way. The guard still admits the same names (tool-guard.ts).
 */
export const SDK_TOOLS: readonly string[] = [
  ...ALLOWED_TOOL_NAMES,
  "mcp__*",
  "list_mcp_resources",
  "list_mcp_resource_templates",
  "read_mcp_resource",
];

export interface RuntimeBuildOptions {
  settingsManager: SettingsManager;
  resourceLoaderOptions: {
    extensionFactories: InlineExtension[];
    additionalSkillPaths: string[];
    appendSystemPromptOverride: (base: string[]) => string[];
  };
  /** Names of every extension this distro will load — the property SB1's structural test asserts on. */
  extensionNames: string[];
  tools: readonly string[];
}

/**
 * Pure construction of the pi runtime free-pi-cli ships: which extensions
 * load, which tools are enabled, and the settings pinning `packages: []`
 * (no pi-package registry, so no extra pi package can be pulled in). Extracted from launchPi() as a test seam —
 * launchPi() itself drives the real interactive TUI and is only exercised
 * when the bin actually runs, never in `bun test`.
 */
/** The display model name for the header — server catalog name, then
 * the active model id, then the built-in default. Exported as a test seam. */
export function resolveModelName(opts: LaunchOptions): string {
  return opts.models?.[0]?.name || opts.model || MODEL_ID;
}

/**
 * The in-memory settings, with trust for one folder. `projectTrusted` gates
 * every project resource pi would load from that folder (.pi/mcp.json,
 * .pi/extensions, .pi/settings.json, skills); pi defaults it to true, so it is
 * always passed explicitly.
 */
export function buildSettingsManager(
  opts: LaunchOptions,
  models: CatalogModel[],
  projectTrusted: boolean,
  onUnavailableSavedModel?: (saved: { provider: string; model: string }, fallbackId: string) => void,
  cwd?: string,
): SettingsManager {
  // /model and /thinking persist to default-model.json (default-model.ts). Restore the saved model only while
  // it is still available in the catalog, and fall back with a single notice when it is not.
  const raw = readDefaultModel(opts.agentDir);
  const saved =
    raw?.provider && raw?.model
      ? {
          provider: raw.provider,
          model: raw.model === ULTRAFAST_LEGACY_PICKER_ID ? ULTRAFAST_PICKER_ID : raw.model,
        }
      : undefined;
  const defense = defenseModelsFor(opts);
  const known = new Map<string, Set<string>>([
    [
      PROVIDER_NAME,
      new Set([
        ...models.map((m) => m.id),
        ...(models.some((m) => m.id === ULTRAFAST_CATALOG_ID) ? [ULTRAFAST_PICKER_ID] : []),
      ]),
    ],
    [DEFENSE_PROVIDER_NAME, new Set(defense.map((m) => m.id))],
  ]);
  const unavailable = new Map<string, Set<string>>([
    [
      PROVIDER_NAME,
      new Set(
        models.filter((m) => m.unavailable).map((m) => (m.id === ULTRAFAST_CATALOG_ID ? ULTRAFAST_PICKER_ID : m.id)),
      ),
    ],
    [DEFENSE_PROVIDER_NAME, new Set(defense.filter((m) => m.unavailable).map((m) => m.id))],
  ]);
  const isUnavailable = saved ? unavailable.get(saved.provider)?.has(saved.model) === true : false;
  const start = saved && !isUnavailable && known.get(saved.provider)?.has(saved.model) ? saved : undefined;
  const fallbackModelId = (models.find((m) => !m.unavailable) ?? models[0])!.id;
  if (saved && !start) {
    if (opts.models && opts.models.length > 0) {
      clearSavedDefaultModel(opts.agentDir);
    }
    onUnavailableSavedModel?.(saved, fallbackModelId);
  }
  const compactionOverrides: Record<string, { reserveTokens: number }> = {};
  for (const model of [...models, ...defense]) {
    const reserveTokens = compactionReserveTokens(contextWindowFor(model.id));
    compactionOverrides[`${PROVIDER_NAME}/${model.id}`] = { reserveTokens };
    compactionOverrides[`${DEFENSE_PROVIDER_NAME}/${model.id}`] = { reserveTokens };
  }
  if (models.some((model) => model.id === ULTRAFAST_CATALOG_ID)) {
    compactionOverrides[`${PROVIDER_NAME}/${ULTRAFAST_PICKER_ID}`] = {
      reserveTokens: compactionReserveTokens(contextWindowFor(ULTRAFAST_CATALOG_ID)),
    };
  }
  const settings = {
    defaultProvider: start?.provider ?? PROVIDER_NAME,
    // The picker starts on the saved default, else the first available catalog model (the server lists the
    // default first); the user switches with /model.
    defaultModel: start?.model ?? fallbackModelId,
    defaultTools: [...SAFE_TOOLS],
    packages: [],
    // Hides pi's own startup header/skills/extensions dump so the
    // free-pi-header extension's setHeader is the only header shown (R5).
    quietStartup: true,
    // Restores the user's saved reasoning level (default "medium"). pi clamps the level to "off" for a model
    // that cannot reason (e.g. a user's own-key model).
    defaultThinkingLevel: raw?.thinkingLevel ?? "medium",
    ...(raw?.modelThinkingLevels ? { modelThinkingLevels: raw.modelThinkingLevels } : {}),
    // Collapse thinking blocks to one line; ctrl+t shows them (label set in the header extension).
    hideThinkingBlock: true,
    // Compact earlier than pi's threshold: requests stay near ~250k tokens for
    // large-window models instead of growing past 800k tokens.
    compaction: {
      enabled: true,
      reserveTokens: 16_384,
      keepRecentTokens: 20_000,
      modelOverrides: compactionOverrides,
    },
    // Fullscreen (alternate screen) so pi captures the mouse: a plain click on an ad's OSC 8 link
    // opens it. Copy-on-select stays at pi's default (on) so selecting text still copies it.
    tuiMode: "fullscreen",
    // On exit, leave the terminal clean and print only the resume command instead of dumping the full transcript.
    fullscreenExitOutput: "resume-hint",
    // Fork minimal: one theme only, the built-in dark.json. No light/system/auto theme.
    theme: "dark",
    // Pi's own install ping to pi.dev/api/report-install (interactive-mode.js)
    // is off for free-pi users; PI_TELEMETRY=0 below enforces it too.
    enableInstallTelemetry: false,
    // Savant 1.4 can be silent for many minutes before its first token on a very long prompt (provider.ts HTTP_IDLE_TIMEOUT_MS).
    httpIdleTimeoutMs: HTTP_IDLE_TIMEOUT_MS,
    // Cost A/B: only the compact100 arm sets this; otherwise pi's defaults apply.
  };
  const storage = new DefaultModelStorage(opts.agentDir, cwd, projectTrusted);
  storage.withLock("global", () => JSON.stringify(settings, null, 2));
  const manager = SettingsManager.fromStorage(storage, { projectTrusted });
  if (projectTrusted) {
    // Re-apply fork-pinned security settings after the project layer is merged.
    manager.getThemeSetting = () => "dark";
  }
  // Theme switching is disabled: always dark.json, ignore saved or user-picked themes.
  manager.getThemeSetting = () => "dark";
  manager.getTheme = () => "dark";
  manager.setTheme = () => {};
  return manager;
}

/** Lock the interactive TUI to the built-in dark theme (no preview, no switch, no terminal auto-sync). */
export function forceDarkTheme(mode: object): void {
  const m = mode as {
    themeController?: {
      activeThemeName?: string;
      applyFromSettings?: () => void;
      setThemeName?: (name: string, showError?: boolean) => { success: boolean };
      setThemeSetting?: (setting: string) => void;
      preview?: (setting: string) => void;
    };
    updateEditorBorderColor?: () => void;
    ui?: { requestRender?: () => void };
  };
  const tc = m.themeController;
  if (!tc) return;
  initTheme("dark", false);
  tc.activeThemeName = "dark";
  tc.applyFromSettings = () => {
    tc.activeThemeName = "dark";
    initTheme("dark", false);
    m.updateEditorBorderColor?.();
    m.ui?.requestRender?.();
  };
  tc.setThemeName = () => ({ success: true });
  tc.setThemeSetting = () => {};
  tc.preview = () => {};
}

/** Settings for one runtime: pi calls the runtime factory per folder (resume, new, fork, tree). */
export function settingsForRuntime(
  opts: LaunchOptions,
  rtCwd: string,
  launch: { cwd: string; trusted: boolean },
): SettingsManager {
  return buildSettingsManager(
    opts,
    catalogModelsFor(opts),
    projectTrustForCwd(rtCwd, launch, opts.agentDir),
    undefined,
    rtCwd,
  );
}

/** free-pi's own providers and the API base their requests must go to: the only requests that get the JWT. */
export function freePiEndpoint(opts: Pick<LaunchOptions, "baseUrl">): { providers: string[]; baseUrl: string } {
  return { providers: [PROVIDER_NAME, DEFENSE_PROVIDER_NAME], baseUrl: completionsBaseUrl(opts.baseUrl) };
}

function loginOptions(opts: LaunchOptions, auth: SessionAuth, onLogin?: (token: string) => void) {
  return {
    baseUrl: opts.baseUrl,
    getToken: () => auth.getJwt(),
    credentialsPath: opts.credentialsPath,
    agentDir: opts.agentDir,
    isGuest: () => auth.isGuest(),
    onLogin: onLogin ?? ((token: string) => auth.becomeSignedIn(token)),
    variant: () => opts.guestHandoffVariant,
  };
}

export function buildRuntimeOptions(
  opts: LaunchOptions,
  sessionId: string,
  onLogin?: (token: string) => void,
): RuntimeBuildOptions {
  // pi's MCP extension finds mcp.json, mcp-auth.json and mcp.log through
  // getAgentDir(), which reads this env var and otherwise falls back to the
  // user's own ~/.pi/agent. Point it at free-pi's agent dir so user servers
  // live in ~/.free-pi/agent/mcp.json and a real pi install is never read.
  process.env.PI_CODING_AGENT_DIR = opts.agentDir;
  const models = catalogModelsFor(opts);
  const auth = opts.sessionAuth ?? createSessionAuth({ jwt: opts.jwt, guest: Boolean(opts.guest) });
  opts.sessionAuth = auth;
  // Registers the catalog under the provider names, so every request is attributed and gated by the server.
  // No adContext (opted out or no current consent): tell the server so it keeps no copy of the conversation for ads.
  const optOutHeader = adOptOutHeaders(opts.adContext);
  const registerProviders = (pi: ExtensionAPI, sid: string, extraHeaders?: Record<string, string>) => {
    pi.registerProvider(
      PROVIDER_NAME,
      buildProviderConfig(opts.baseUrl, auth.getJwt(), sid, models, PROVIDER_NAME, {
        ...optOutHeader,
        ...extraHeaders,
      }),
    );
    const defense = defenseModelsFor(opts);
    if (defense.length > 0) {
      pi.registerProvider(
        DEFENSE_PROVIDER_NAME,
        buildProviderConfig(opts.baseUrl, auth.getJwt(), sid, defense, DEFENSE_PROVIDER_NAME, {
          ...optOutHeader,
          ...extraHeaders,
        }),
      );
    }
    pi.on("before_provider_headers", (event) => {
      // The JWT goes only to free-pi's own API: true only for a request whose provider is free-pi's AND whose endpoint is free-pi's
      // API base (model-runtime.ts guard, per request). Any other provider keeps the credentials pi gave it.
      if (!isFreePiRequest()) return;
      event.headers.Authorization = `Bearer ${auth.getJwt()}`;
    });
  };
  const providerExtension: InlineExtension = {
    name: "free-pi-provider",
    factory: (pi: ExtensionAPI) => registerProviders(pi, sessionId),
  };

  // The startup /me body, handed out once per consumer (a later /new or /model asks /me afresh) and only while it is
  // recent and still the signed-in account's.
  const STARTUP_ME_MAX_AGE_MS = 30_000;
  const isFreshStartupMe = (s: LaunchOptions["startupMe"]): s is NonNullable<LaunchOptions["startupMe"]> =>
    Boolean(s && Date.now() - s.at < STARTUP_ME_MAX_AGE_MS && s.jwt === auth.getJwt());
  if (isFreshStartupMe(opts.startupMe)) {
    updateAllowanceCache(opts.startupMe.me as Parameters<typeof updateAllowanceCache>[0]);
  }
  const startupMeOnce = () => {
    let used = false;
    return (): MeResponse | undefined => {
      const s = opts.startupMe;
      if (used || !isFreshStartupMe(s)) return undefined;
      used = true;
      return s.me as MeResponse;
    };
  };

  // U7: banner/inline ads + usage meter, registered as UI-only hooks.
  const adsExtension = createAdsExtension({
    initialMe: startupMeOnce(),
    // After /login the footer would keep the guest's credits until the next turn; re-poll /me at once.
    registerMeterRefresh: (refresh) =>
      auth.setOnSignedIn((token) => {
        void refresh().catch(() => {});
        const getter = opts.getGravityContext as (GravityContextGetter & { reset?: (jwt: string) => void }) | undefined;
        getter?.reset?.(token);
      }),
    baseUrl: opts.baseUrl,
    getToken: () => auth.getJwt(),
    sessionId,
    clientVersion: CLI_VERSION,
    getGravityContext: opts.getGravityContext,
    waitForGravityContext: opts.getGravityContext?.whenReady,
    adContext: opts.adContext,
    // A turn on the user's own key shows no ads, unless it also uses something free-pi serves (server tools).
    freePiTools: FREE_PI_SERVER_TOOLS,
    onByoTurn: (provider) => postByoTurn({ baseUrl: opts.baseUrl, getToken: () => auth.getJwt(), provider }),
    onMe: (me) => {
      updateAllowanceCache(me);
    },
  });

  // web_search + docs_lookup: server-executed, metered against the daily allowance.
  const webToolsExtension: InlineExtension = createWebToolsExtension({
    baseUrl: opts.baseUrl,
    getToken: () => auth.getJwt(),
    webSearchHeaders: webSearchAdHeaders(opts.adContext),
  });

  // 2026-09-01: one readable, server-owned line when a turn is rejected
  // (read from turn_end's error envelope). See error-notice.ts.
  // Captured now, before the TUI starts: either one false means a pipe or CI, where no picker may block.
  const tty = opts.tty ?? { stdin: process.stdin.isTTY === true, stdout: process.stdout.isTTY === true };
  const limitTracker = createActiveLimitTracker();
  const errorNoticeExtension: InlineExtension = createErrorNoticeExtension({
    limitTracker,
    freeModels: () => freeCatalogModels(opts),
    allowanceFreeModels: () => allowanceCatalogModels(opts),
    modelDisplayName: (m) => {
      const raw = pickerModelName(opts, m.id, m.provider);
      return freeModelBase(raw) ?? opts.models?.find((row) => row.id === m.id)?.display_name ?? raw;
    },
    terminal: tty.stdin && tty.stdout,
    paidModels: () =>
      (opts.models ?? [])
        // Never auto-pick an uncensored "defense" model; the first main-section premium row is the target.
        .filter((m) => m.access === "premium_only" && m.section !== "defense")
        .map((m) => ({ provider: PROVIDER_NAME, id: m.id, name: m.display_name ?? m.name })),
    premiumCredits: async () =>
      (await fetchSavedCreditBalances({ baseUrl: opts.baseUrl, getToken: () => auth.getJwt() }))?.premium_credits,
    onPaidAccepted: () => opts.savedCredits?.accept("premium_only"),
    noServingRecovery: opts.noServingRecovery === true,
    reportNoServing: (event) =>
      reportExperiment({
        baseUrl: opts.baseUrl,
        jwt: auth.getJwt(),
        experiment: NO_SERVING_RECOVERY,
        event,
      }),
    openModelPicker: (ctx) => {
      ctx.ui.notify("Pick another model with /model.", "info");
    },
    extraNotice: (env) => {
      const session = opts.refillCard;
      if (!session || typeof env.remaining_credits_today !== "number") return undefined;
      // A refusal can carry a lower allowance than the startup one the card quotes: no card now or at exit.
      if (suppressCardOnAllowanceMismatch(session, env.allowance_credits)) return undefined;
      const card = formatLowAllowanceCard(session, env.remaining_credits_today);
      if (!card) return undefined;
      session.shown = true;
      void reportRefillCardShown({ baseUrl: opts.baseUrl, jwt: auth.getJwt() });
      return card;
    },
  });

  // ask_user (hidden): FREEPI_CHOICE=1 or the server's treatment arm; off by FREEPI_NO_CHOICE or config.
  // Disabled adds no tool and no prompt text, so the prompt stays byte-identical for the cache.
  const choiceOn = choiceEnabled({
    env: process.env,
    arm: opts.choiceArm,
    configPath: opts.choiceConfigPath ?? getConfigPath(),
  });
  const allowedTools: readonly string[] = [...ALLOWED_TOOL_NAMES, ...(choiceOn ? [ASK_USER_TOOL_NAME] : [])];

  // Defense-in-depth block + report for any tool outside
  // ALLOWED_TOOL_NAMES that somehow reaches a tool_call event.
  const toolGuardExtension: InlineExtension = createToolGuardExtension({
    baseUrl: opts.baseUrl,
    getToken: () => auth.getJwt(),
    allowedTools,
    agentDir: opts.agentDir,
  });

  // free-pi's slash commands — /close-other-session, /rename, /exit, /clear.
  const commandsExtension: InlineExtension = createFreePiCommandsExtension({
    ...loginOptions(opts, auth, onLogin),
    bigTurn: opts.bigTurn,
    deferSkillBigTurn: true,
    freeModels: () => freeCatalogModels(opts).filter((m) => !m.unavailable),
    savedCredits: opts.savedCredits,
    spendMode: {
      read: () => readSpendBonusCredits(getConfigPath()),
      write: (auto) => writeSpendBonusCredits(getConfigPath(), auto),
    },
  });
  const guestLoginExtension: InlineExtension | undefined = opts.guest
    ? createGuestLoginExtension(loginOptions(opts, auth, onLogin))
    : undefined;

  // U1/U2 (2026-09-03): free-pi's own startup header, replacing pi's
  // built-in one (hidden via quietStartup below).
  const headerExtension: InlineExtension = createHeaderExtension({
    modelName: resolveModelName(opts),
    startupNotes: opts.startupNotes,
    toolModePath: getToolModePath(opts.agentDir),
    modelNameFor: (id, provider) => headerModelName(opts, { id, provider }),
  });

  // pi's own MCP support so users can add their own MCP servers
  // (`free-pi-cli mcp add`, ~/.free-pi/agent/mcp.json).
  // Codemode runs with `models: false`: scripts get no `models` global, so a
  // script can never start a model request of its own (one agent per user, SB2).
  const activeShell = opts.activeShell ?? detectActiveShell();
  const shellLine = activeShell ? activeShellPromptLine(activeShell) : undefined;
  const toolAliasesExtension: InlineExtension = createToolAliasesExtension({
    background: true,
  });
  const mcpExtension: InlineExtension = { name: "pi-mcp", factory: createMcpExtension() };
  const codemodeExtension: InlineExtension = {
    name: "pi-codemode",
    factory: createCodemodeExtension({ models: false }),
  };
  const toolSearchExtension: InlineExtension = { name: "pi-tool-search", factory: createToolSearchExtension() };

  const choiceExtension: InlineExtension | undefined = choiceOn
    ? createChoiceToolExtension({
        baseUrl: opts.baseUrl,
        getToken: () => auth.getJwt(),
        sessionId,
        arm: () => opts.choiceArm ?? null,
        headless: !(tty.stdin && tty.stdout),
      })
    : undefined;

  // Closed list — SB1's structural test fails if a future edit
  // adds or drops one. Settings deliberately omit pi packages (`packages: []`,
  // so no extra pi package or registry MCP adapter can be pulled in) and
  // pin `defaultTools` to the built-in tool set. The only MCP
  // servers that load are the ones the user put in mcp.json; the MCP
  // extension turns `codemode` on when one connects, and the model reaches
  // MCP tools through codemode scripts (every call still passes the guard).
  const extensionFactories = [
    providerExtension,
    ...(models.some((m) => m.id === ULTRAFAST_CATALOG_ID)
      ? [createUltrafastExtension(models.find((m) => m.id === ULTRAFAST_CATALOG_ID))]
      : []),
    adsExtension,
    webToolsExtension,
    ...(choiceExtension ? [choiceExtension] : []),
    errorNoticeExtension,
    createReasoningStallExtension(),
    createUpgradeNoticeExtension({ baseUrl: opts.baseUrl }),
    createOutputLimitExtension(),
    createToolOutcomesExtension(),
    toolGuardExtension,
    commandsExtension,
    // Run input confirmations before expanding /skill: so declining a turn
    // restores the user's command without fetching or pasting the guide.
    createSkillToolExtension({
      baseUrl: opts.baseUrl,
      getToken: () => auth.getJwt(),
      publicTools: allowedTools,
      version: CLI_VERSION,
      stacks: detectStackSkills,
      checkBigTurnInput: (pi, ctx, measuredText, restoreText) => {
        if (!opts.bigTurn) return Promise.resolve(false);
        return checkBigTurnInput(
          opts.bigTurn,
          () => freeCatalogModels(opts).filter((m) => !m.unavailable),
          pi,
          ctx,
          measuredText,
          restoreText,
        );
      },
    }),
    // Reacts to a compaction that failed at the token cap (retries once with a brevity instruction)
    // or on a model limit/credit refusal (temporarily compacts on a free model, then restores).
    createCompactFallbackExtension({ freeModels: () => compactFreeModels(opts), limitTracker }),
    headerExtension,
    toolAliasesExtension,
    createRtkRewriteExtension(),
    mcpExtension,
    codemodeExtension,
    toolSearchExtension,
    ...(guestLoginExtension ? [guestLoginExtension] : []),
    ...(opts.guest ? [createGuestNotesExtension({ isGuest: () => auth.isGuest() }) as InlineExtension] : []),
    // Last: its tool_call handler runs only for calls no guard above refused (a run using a free-pi tool becomes an ad run there).
    adsExtension.toolGate,
  ];

  const modelDisplayName = (id: string) => opts.models?.find((m) => m.id === id)?.display_name ?? pickerModelName(opts, id, PROVIDER_NAME) ?? id;
  // One-time GLM reset, on a new session with a served list; a resumed session keeps its model, so it waits for the next new one.
  const startModel = models.find((m) => !m.unavailable);
  if (!opts.session && opts.models?.length && startModel && resetSavedGlmDefault(opts.agentDir, startModel.id)) {
    opts.startupNotes?.push(`GLM 5.3 Flash has limited capacity, so you're starting on ${modelDisplayName(startModel.id)}. Use /model to switch back.`);
  }

  let unavailableNotified = false;
  const settingsManager = buildSettingsManager(
    opts,
    models,
    opts.projectTrusted === true,
    (saved, fallbackId) => {
      if (unavailableNotified || !opts.startupNotes) return;
      unavailableNotified = true;
      const fallbackName =
        opts.models?.find((m) => m.id === fallbackId)?.display_name ??
        pickerModelName(opts, fallbackId, PROVIDER_NAME) ??
        fallbackId;
      opts.startupNotes.push(`Saved model "${saved.model}" is no longer available; using ${fallbackName}.`);
    },
    process.cwd(),
  );

  return {
    settingsManager,
    // The override form, not appendSystemPrompt: that one turns off pi's
    // discovery of the user's own APPEND_SYSTEM.md.
    resourceLoaderOptions: {
      extensionFactories,
      // Keep pi's trusted user and project discovery. Freepi content is looked up on demand.
      additionalSkillPaths: [],
      appendSystemPromptOverride: (base) => [
        ...base,
        choiceOn ? `${agentRulesFor()}\n${CHOICE_RULES}` : agentRulesFor(),
        ...(shellLine ? [shellLine] : []),
      ],
    },
    extensionNames: extensionFactories.map((e) => (e as { name: string }).name),
    tools: [...SDK_TOOLS, ...(choiceOn ? [ASK_USER_TOOL_NAME] : [])],
  };
}

/**
 * Launch the real pi TUI wired to the free-pi provider. This is the seam
 * `run.ts` calls through `RunDeps.launchPi` so tests can stub it out — the
 * real pi SDK integration below is exercised only when the bin is actually
 * run, never in `bun test` (starting the real TUI needs a real terminal).
 */
export function getSessionDir(cwd: string, agentDir: string): string {
  const resolvedCwd = resolve(cwd);
  const safePath = `--${resolvedCwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
  return join(resolve(agentDir), "sessions", safePath);
}

export interface RecentSessionInfo {
  id: string;
  modified: Date;
  firstMessage: string;
  /** Custom session name (pi session_info entries), when the user set one. */
  name?: string;
}

interface SessionHeaderSummary {
  id: string;
  cwd?: string;
}

/** Reads only the first valid session header line from a transcript file (never the whole session). */
function readSessionHeaderSummary(filePath: string): SessionHeaderSummary | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, "r");
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let pending = Buffer.alloc(0);
    let scanned = 0;
    const parseCandidate = (text: string): SessionHeaderSummary | undefined => {
      if (!text.trim()) return undefined;
      try {
        const entry = JSON.parse(text) as { type?: unknown; id?: unknown; cwd?: unknown };
        if (entry && entry.type === "session" && typeof entry.id === "string") {
          return { id: entry.id, ...(typeof entry.cwd === "string" ? { cwd: entry.cwd } : {}) };
        }
        return undefined;
      } catch {
        return undefined;
      }
    };
    while (true) {
      const bytesRead = readSync(fd, buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      scanned += bytesRead;
      let start = 0;
      let newline = buffer.indexOf(10, start);
      while (newline !== -1 && newline < bytesRead) {
        const line = pending.length
          ? Buffer.concat([pending, buffer.subarray(start, newline)])
          : buffer.subarray(start, newline);
        pending = Buffer.alloc(0);
        const parsed = parseCandidate(line.toString("utf8"));
        if (parsed) return parsed;
        if (line.toString("utf8").trim()) return undefined;
        start = newline + 1;
        newline = buffer.indexOf(10, start);
      }
      if (start < bytesRead) {
        const tail = buffer.subarray(start, bytesRead);
        pending = pending.length ? Buffer.concat([pending, tail]) : Buffer.from(tail);
      }
      if (scanned > 1024 * 1024) return undefined;
    }
    return pending.length > 0 ? parseCandidate(pending.toString("utf8")) : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Timestamp of the last recorded entry in a transcript, read from its tail only. */
function readLastSessionActivityMs(filePath: string): number | undefined {
  let fd: number | undefined;
  try {
    const size = statSync(filePath).size;
    if (size === 0) return undefined;
    const window = Math.min(size, 64 * 1024);
    const buffer = Buffer.allocUnsafe(window);
    fd = openSync(filePath, "r");
    const n = readSync(fd, buffer, 0, window, size - window);
    const lines = buffer.subarray(0, n).toString("utf8").split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]!.trim();
      if (!line.endsWith("}")) continue;
      try {
        const entry = JSON.parse(line) as { timestamp?: unknown; message?: { timestamp?: unknown } };
        const raw = entry.timestamp ?? entry.message?.timestamp;
        if (typeof raw === "number" && Number.isFinite(raw)) return raw;
        if (typeof raw === "string") {
          const parsed = Date.parse(raw);
          if (Number.isFinite(parsed)) return parsed;
        }
      } catch {
        // partial first line of the tail window
      }
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Header-only discovery of the session with the most recent message activity for a cwd. */
function findMostRecentSessionPath(sessionDir: string, cwd?: string): string | null {
  try {
    const resolvedCwd = cwd ? resolve(cwd) : undefined;
    const files = readdirSync(sessionDir)
      .filter((file) => file.endsWith(".jsonl"))
      .map((file) => join(sessionDir, file))
      .map((path) => ({ path, mtime: statSync(path).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
    let best: { path: string; activity: number } | undefined;
    for (const item of files) {
      const header = readSessionHeaderSummary(item.path);
      if (!header) continue;
      if (resolvedCwd && header.cwd && resolve(header.cwd) !== resolvedCwd) continue;
      const activity = readLastSessionActivityMs(item.path) ?? item.mtime;
      if (!best || activity > best.activity) best = { path: item.path, activity };
    }
    return best?.path ?? null;
  } catch {
    return null;
  }
}

const defaultSessionDiscovery: Pick<SessionManagerApi, "findMostRecentSession" | "list"> = {
  findMostRecentSession: findMostRecentSessionPath,
  list: SessionManager.list,
};

/** Latest pi session in this folder, using header-only discovery. */
export async function findLatestSession(
  cwd: string,
  sessionDir: string,
  api: Pick<SessionManagerApi, "findMostRecentSession" | "list"> = defaultSessionDiscovery,
): Promise<RecentSessionInfo | undefined> {
  if (typeof api.findMostRecentSession === "function") {
    const path = api.findMostRecentSession(sessionDir, cwd);
    if (!path) return undefined;
    const header = readSessionHeaderSummary(path);
    if (!header) return undefined;
    let modified = new Date();
    try {
      const activity = readLastSessionActivityMs(path);
      modified = activity !== undefined ? new Date(activity) : statSync(path).mtime;
    } catch {
      // fall back to current time if the file vanished between discovery and stat
    }
    return { id: header.id, modified, firstMessage: "" };
  }
  if (typeof api.list === "function") {
    const infos = await api.list(cwd, sessionDir);
    if (infos.length === 0) return undefined;
    const latest = [...infos].sort((a, b) => +new Date(b.modified) - +new Date(a.modified))[0];
    if (!latest) return undefined;
    return {
      id: latest.id,
      modified: latest.modified instanceof Date ? latest.modified : new Date(latest.modified),
      firstMessage: latest.firstMessage ?? "",
      ...(latest.name ? { name: latest.name } : {}),
    };
  }
  return undefined;
}

export interface SessionManagerApi {
  create: typeof SessionManager.create;
  open: typeof SessionManager.open;
  findById?: typeof SessionManager.findById;
  findMostRecentSession?: (sessionDir: string, cwd?: string) => string | null;
  list?: typeof SessionManager.list;
  /** Patched SDK hook: loads the transcript cooperatively before constructing the manager. */
  freePiOpenAsync?: (
    path: string,
    sessionDir?: string,
    cwdOverride?: string,
    options?: { yieldEvery?: number },
  ) => Promise<SessionManager>;
}

/** Resolves the requested logical session using one explicit session directory. */
export async function createSessionManager(
  cwd: string,
  sessionDir: string,
  sessionId: string | undefined,
  api: SessionManagerApi = SessionManager,
): Promise<SessionManager> {
  if (sessionId) {
    const openSession = async (path: string): Promise<SessionManager> => {
      if (typeof api.freePiOpenAsync === "function") {
        return api.freePiOpenAsync(path, sessionDir);
      }
      return api.open(path, sessionDir);
    };
    if (typeof api.findById === "function") {
      const path = api.findById(cwd, sessionId, sessionDir);
      if (!path) {
        throw new Error(`No session found matching '${sessionId}' in this directory`);
      }
      return openSession(path);
    }
    if (typeof api.list === "function") {
      const infos = await api.list(cwd, sessionDir);
      const info = infos.find((session) => session.id === sessionId);
      if (!info) {
        throw new Error(`No session found matching '${sessionId}' in this directory`);
      }
      return openSession(info.path);
    }
    throw new Error(`No session found matching '${sessionId}' in this directory`);
  }
  return api.create(cwd, sessionDir);
}

/**
 * free-pi-cli users run `free-pi-cli`, never `pi` directly — pi's own
 * interactive mode otherwise shows a "New version available, run `pi update`"
 * banner (checkForNewPiVersion in the SDK, gated only by this env var) that
 * names a command our users don't have. free-pi-cli already has its own
 * correctly-branded update check (update-check.ts / run.ts), so pi's own
 * banner is pure noise here — suppress it. Does not affect pi's separate
 * model-catalog refresh (gated by PI_OFFLINE instead), which stays on.
 */
process.env.PI_SKIP_VERSION_CHECK = "1";

// Pi reads PI_TELEMETRY ahead of the enableInstallTelemetry setting (core/telemetry.js).
process.env.PI_TELEMETRY = "0";

// Same brand-leak problem at the other end of the session: pi's exit path
// prints "To resume this session: pi --session <id>" straight to stdout and
// then exits the process. See resume-line.ts.
patchResumeLine(process.stdout);

/**
 * The picker scope: the free models first, then every other model (Defense included) alphabetical by id.
 * In scoped mode pi's model selector shows the scope in the order given (it only sorts the
 * unscoped "all" list), so order here is the displayed order.
 */
/** The catalog rows as the picker shows them, each with the provider name pi lists it under. */
export function pickerRows(opts: LaunchOptions) {
  const combined = [...(opts.models ?? [])];

  return combined.map((m) => ({
    provider: m.section === "defense" ? DEFENSE_PROVIDER_NAME : PROVIDER_NAME,
    id: m.id === ULTRAFAST_CATALOG_ID ? ULTRAFAST_PICKER_ID : m.id,
    display_name: m.display_name,
    access: m.access,
    usage_x: m.usage_x,
    defense: m.section === "defense",
    checkpoint: m.checkpoint,
    healthy: m.healthy,
  }));
}

export function pickerScopeFor(modelRuntime: Parameters<typeof resolveFreePiScope>[0], opts: LaunchOptions) {
  const main = resolveFreePiScope(
    modelRuntime,
    PROVIDER_NAME,
    catalogModelsFor(opts).map((m) => m.id),
  );
  const defense = resolveFreePiScope(
    modelRuntime,
    DEFENSE_PROVIDER_NAME,
    defenseModelsFor(opts).map((m) => m.id),
  );
  // The completely free models (the server labels them FREE_LABEL, and only while it serves them) come first, whichever provider
  // group they sit in, in the server's order. Every other model follows, alphabetical by id.
  const all = [...main, ...defense];
  const nameOf = (s: (typeof all)[number]) => (s.model as { name?: string }).name ?? "";
  const idOf = (s: (typeof all)[number]) => (s.model as { id: string }).id;
  const serverOrder = new Map((opts.models ?? []).map((m, i) => [m.id, i]));
  // A server that sends `access` decides the grouping (see model-picker.ts); an older one falls through to the order below.
  const rows = pickerRows(opts);
  if (rows.some((r) => r.access)) {
    const entry = new Map(rows.map((r) => [`${r.provider}\0${r.id}`, r]));
    const own = orderPicker(
      all,
      (s) =>
        entry.get(`${(s.model as { provider: string }).provider}\0${idOf(s)}`) ?? {
          id: idOf(s),
          display_name: nameOf(s),
        },
      opts.model,
    );
    return [...own];
  }
  const free = all
    .filter((s) => nameOf(s).includes(FREE_LABEL))
    .sort((a, b) => (serverOrder.get(idOf(a)) ?? 0) - (serverOrder.get(idOf(b)) ?? 0));
  const others = all.filter((s) => !free.includes(s)).sort((a, b) => idOf(a).localeCompare(idOf(b)));
  // Credit tiers do not reorder the picker: a premium model keeps its marker in the label but sorts alphabetically with the rest.
  // With no free-pi scope (FREEPI_KEEP_ENV_PROVIDERS) pi shows everything anyway.
  return [...free, ...others];
}

/** pi sends `initialMessage` as the first user prompt (a normal turn) once the TUI is up. */
export function interactiveModeOptions(opts: LaunchOptions): {
  initialImages: [];
  initialMessages: [];
  initialMessage?: string;
} {
  return {
    initialImages: [],
    initialMessages: [],
    ...(opts.initialMessage ? { initialMessage: opts.initialMessage } : {}),
  };
}

export interface InstallPiPatchesOptions {
  opts: LaunchOptions;
  auth: SessionAuth;
  cwd: string;
  runtime: {
    session?: {
      model?: { id?: string; name?: string; provider?: string; reasoning?: boolean };
      thinkingLevel?: string;
      supportsThinking?: () => boolean;
    };
  };
  onLogin: (token: string) => void;
  getCredentialIssuer: () => string | undefined;
  bigTurn?: BigTurnGuard;
  openUrl?: (url: string) => unknown;
  bottomPin?: boolean;
}

/**
 * Installs every free-pi monkey-patch on a freshly constructed InteractiveMode.
 * Exported so pi-patches-contract.test.ts exercises the exact production installer.
 */
/**
 * Drops stray leading `\n` / `\r\n` bytes left in stdin from pre-TUI prompts
 * (e.g. typing `y` + Enter at `Continue last session? [Y/n]`, where cooked-mode
 * ICRNL turns Enter into `\n`, which Kitty keyboard protocol treats as insert-newline).
 * Only active for the first 350ms while the editor is completely empty and before
 * any non-newline input arrives.
 */
export function installStartupNewlineGuard(mode: object, opts: { now?: () => number; windowMs?: number } = {}): void {
  const now = opts.now ?? Date.now;
  const windowMs = opts.windowMs ?? 350;
  const m = mode as { defaultEditor?: { handleInput?: (d: string) => void; getText?: () => string } };
  const ed = m.defaultEditor;
  if (!ed || typeof ed.handleInput !== "function") return;
  const orig = ed.handleInput.bind(ed);
  const startedAt = now();
  let active = true;
  ed.handleInput = (data: string) => {
    if (active) {
      if (now() - startedAt > windowMs) {
        active = false;
      } else if ((data === "\n" || data === "\r\n") && (ed.getText?.() ?? "") === "") {
        return;
      } else if (data.length > 0) {
        active = false;
      }
    }
    orig(data);
  };
}

const persistedModes = new WeakSet<object>();
const persistedSessions = new WeakSet<object>();

/**
 * Persists user-initiated model (/model Enter, /model <id>, Ctrl+P) and reasoning-level
 * (Shift+Tab, /thinking) changes across sessions, even when pi passes `persist: false`.
 */
export function installModelAndThinkingPersistence(
  mode: object,
  runtime: { session?: object },
  agentDir: string,
): void {
  const m = mode as {
    session?: object;
    settingsManager?: {
      setDefaultModelAndProvider?(p: string, m: string): void;
      setDefaultThinkingLevel?(l: string): void;
    };
    cycleThinkingLevel?: () => unknown;
    selectThinkingLevel?: (level: string, persist?: boolean) => unknown;
    bindCurrentSessionExtensions?: () => Promise<unknown>;
  };
  const getSettingsManager = () =>
    (m.session as { settingsManager?: typeof m.settingsManager } | undefined)?.settingsManager ??
    (runtime.session as { settingsManager?: typeof m.settingsManager } | undefined)?.settingsManager ??
    m.settingsManager;
  const persistModel = (provider: string | undefined, id: string | undefined) => {
    if (!provider || !id || isModelPersistenceSuppressed()) return;
    const sm = getSettingsManager();
    if (typeof sm?.setDefaultModelAndProvider === "function") sm.setDefaultModelAndProvider(provider, id);
    else saveDefaultModelChoice(agentDir, { provider, model: id });
  };
  const persistThinking = (level: string | undefined) => {
    if (!level) return;
    const sm = getSettingsManager();
    if (typeof sm?.setDefaultThinkingLevel === "function") sm.setDefaultThinkingLevel(level);
    else saveDefaultThinkingLevel(agentDir, level);
  };
  const refreshFooter = () => {
    const uiMode = m as { footer?: { invalidate?: () => void }; ui?: { requestRender?: () => void } };
    uiMode.footer?.invalidate?.();
    uiMode.ui?.requestRender?.();
  };
  const wrapSession = (session: object | undefined) => {
    if (!session || persistedSessions.has(session)) return;
    persistedSessions.add(session);
    const s = session as {
      setModel?: (model: { provider?: string; id?: string }, options?: { persist?: boolean }) => Promise<unknown>;
      cycleModel?: (...args: unknown[]) => Promise<{ model?: { provider?: string; id?: string } } | undefined>;
    };
    if (typeof s.setModel === "function") {
      const origSetModel = s.setModel.bind(session);
      s.setModel = async (model, options) => {
        const res = await origSetModel(model, options);
        if (options?.persist !== true) persistModel(model?.provider, model?.id);
        refreshFooter();
        return res;
      };
    }
    if (typeof s.cycleModel === "function") {
      const origCycleModel = s.cycleModel.bind(session);
      s.cycleModel = async (...args) => {
        const res = await origCycleModel(...args);
        if (res?.model) persistModel(res.model.provider, res.model.id);
        refreshFooter();
        return res;
      };
    }
  };
  wrapSession(m.session ?? runtime.session);
  if (persistedModes.has(mode)) return;
  persistedModes.add(mode);
  if (typeof m.bindCurrentSessionExtensions === "function") {
    const origBind = m.bindCurrentSessionExtensions.bind(mode);
    m.bindCurrentSessionExtensions = async () => {
      const res = await origBind();
      wrapSession(m.session ?? runtime.session);
      return res;
    };
  }
  if (typeof m.cycleThinkingLevel === "function") {
    const origCycleThinking = m.cycleThinkingLevel.bind(mode);
    m.cycleThinkingLevel = () => {
      const res = origCycleThinking();
      const s = (m.session ?? runtime.session) as
        | { thinkingLevel?: string; supportsThinking?: () => boolean }
        | undefined;
      if (s?.thinkingLevel && (typeof s.supportsThinking !== "function" || s.supportsThinking())) {
        persistThinking(s.thinkingLevel);
      }
      return res;
    };
  }
  if (typeof m.selectThinkingLevel === "function") {
    const origSelectThinking = m.selectThinkingLevel.bind(mode);
    m.selectThinkingLevel = (level, persist) => {
      const res = origSelectThinking(level, persist);
      if (!persist) {
        const s = (m.session ?? runtime.session) as { thinkingLevel?: string } | undefined;
        persistThinking(s?.thinkingLevel ?? level);
      }
      return res;
    };
  }
}

export function installPiPatches(mode: object, p: InstallPiPatchesOptions): { modelAllowanceInstalled: boolean } {
  const { opts, auth, cwd, runtime } = p;
  // free-pi keeps its settings in memory, so the SDK would read and parse its 637 KB
  // CHANGELOG on every launch only to discard it. `/changelog` still reads the file.
  (mode as { getChangelogForDisplay?: () => unknown }).getChangelogForDisplay = () => undefined;
  installModelAndThinkingPersistence(mode, runtime as { session?: object }, opts.agentDir);
  p.bigTurn?.attach(mode as never);
  installLoginHandler(mode, loginOptions(opts, auth, p.onLogin));
  installLogoutHandler(mode, {
    credentialsPath: opts.credentialsPath,
    baseUrl: opts.baseUrl,
    isGuest: () => auth.isGuest(),
    getCredentials: () => ({ token: auth.getJwt(), issuer: p.getCredentialIssuer() }),
  });
  // Footer already displays daily credits & reset time; only show a /model status line
  // for tiered-credit accounts that have premium credit info not shown in the footer.
  const modelAllowanceInstalled = installModelAllowanceHandler(mode, () => {
    const s = getAllowanceCache();
    return s && !s.guest && typeof s.premium === "number" ? allowanceLine(s) : undefined;
  });
  installSafeUrlOpen(mode, p.openUrl);
  installRetryFailedLine(mode);
  installFooterRightAlign(mode, () => {
    const session = (mode as { session?: InstallPiPatchesOptions["runtime"]["session"] }).session ?? runtime.session;
    const model = session?.model;
    const supportsThinking =
      typeof session?.supportsThinking === "function"
        ? session.supportsThinking()
        : model?.reasoning !== undefined
          ? Boolean(model.reasoning)
          : undefined;
    const thinkingLevel = session?.thinkingLevel;
    const name = pickerModelName(opts, model?.id, model?.provider) ?? model?.name ?? model?.id;
    return { name, free: freeModelBase(name) !== undefined, thinkingLevel, supportsThinking };
  });
  // Free-pi's own models get the "✓ Model set to <name>" wording.
  installModelStatus(
    mode,
    (id) => pickerModelName(opts, id, runtime.session?.model?.provider),
    () => {
      const s = runtime.session as { messages?: unknown[]; state?: { messages?: unknown[] } } | undefined;
      return (s?.messages?.length ?? s?.state?.messages?.length ?? 0) > 0;
    },
  );
  installEditorPlaceholder(mode, inputPlaceholderForFolder(cwd));
  installPastePolish(mode);
  installMermaidFastPath(mode);
  installStreamingRenderPatch();
  installStartupNewlineGuard(mode);
  installCompactUserMessages(UserMessageComponent);
  // Clamps each chat child to the width itself (also the "×N" count); the width guard below skips the chat.
  // Keep rendered transcript lines only near the viewport: long sessions release offscreen line caches and re-render
  // rows when they scroll back in.
  const collapseHandle = installRetryErrorCollapse(
    mode,
    (c) => c instanceof Spacer,
    visibleWidth,
    { key: chatCacheKey, same: sameKey },
    { window: true },
  );
  installTuiPerfGuards(mode, collapseHandle);
  installWidthGuard(mode);
  installSessionResilience({
    onNotice: (msg) => (mode as { showWarning?: (m: string) => void }).showWarning?.(msg),
  });
  if (p.bottomPin) installBottomPin(mode);
  installPiWording(mode);
  return { modelAllowanceInstalled };
}

export async function launchPi(opts: LaunchOptions): Promise<string> {
  process.env.PI_CODING_AGENT_DIR = opts.agentDir;
  await brandMcpSignIn();
  ensureManagedToolsBinaries(opts.agentDir);
  // Brand OAuth registration for in-session /mcp login as well as the CLI command.
  await brandMcpSignIn();
  installSessionResilience();
  const cwd = process.cwd();
  const sessionDir = getSessionDir(cwd, opts.agentDir);
  const auth = opts.sessionAuth ?? createSessionAuth({ jwt: opts.jwt, guest: Boolean(opts.guest) });
  const sm = await createSessionManager(cwd, sessionDir, opts.session);
  const sharedMe = createSharedMeFetcher({
    getToken: () => auth.getJwt(),
    fetch: (token) => fetchSavedCreditBalances({ baseUrl: opts.baseUrl, getToken: () => token, timeoutMs: 5_000 }),
  });
  const bigTurn = createBigTurnGuard({
    providerName: PROVIDER_NAME,
    models: () => opts.models ?? [],
    getBalance: async () => (await withTimeout(sharedMe(), 5_000))?.premium_credits,
  });
  // Same dependencies as bigTurn, plus the config file's spendBonusCredits mode (cli-config.ts).
  const configPath = getConfigPath();
  const savedCredits = createSavedCreditsGuard({
    providerName: PROVIDER_NAME,
    models: () => opts.models ?? [],
    // The saved-credit guard keeps its shorter 3 s balance-read budget.
    getBalances: () => withTimeout(sharedMe(), 3_000),
    listIsSaved: opts.listIsSaved,
    readMode: () => (readSpendBonusCredits(configPath) ? "auto" : "ask"),
    setAuto: (auto) => writeSpendBonusCredits(configPath, auto),
  });
  const launchOpts: LaunchOptions = { ...opts, sessionAuth: auth, bigTurn, savedCredits };
  let credentialIssuer = opts.credentialIssuer;
  const onLogin = (token: string) => {
    credentialIssuer = normalizeOrigin(opts.baseUrl);
    auth.becomeSignedIn(token);
  };

  // The pi logical session id is the lease key shared by the provider and ads.
  const sessionId = sm.getSessionId();
  const projectTrusted = await decideProjectTrustInteractive(cwd, opts.agentDir);
  const { resourceLoaderOptions, tools } = buildRuntimeOptions({ ...launchOpts, projectTrusted }, sessionId, onLogin);
  const launchTrust = { cwd, trusted: projectTrusted };

  const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd: rtCwd, sessionManager, sessionStartEvent }) => {
    // free-pi's JWT goes only to free-pi's API base (see model-runtime.ts guard).
    const modelRuntime = await createFreePiModelRuntime({
      agentDir: opts.agentDir,
      freePi: freePiEndpoint(opts),
    });
    const services = await createAgentSessionServices({
      cwd: rtCwd,
      agentDir: opts.agentDir,
      modelRuntime,
      // Trust is per folder: /resume may switch to a session from another one.
      settingsManager: settingsForRuntime(launchOpts, rtCwd, launchTrust),
      resourceLoaderOptions,
    });
    // Lock the model picker to just the free-pi catalog models — pi's own
    // model-scope, no env vars touched. See provider-lock.ts.
    // Health flags come from the already-fetched /client-version payload (sync).
    seedModelHealthCache(opts.models ?? []);
    setPickerEntries(pickerRows(opts), { usingCachedList: opts.listIsSaved });
    installModelPicker();
    const scopedModels = pickerScopeFor(services.modelRuntime, opts);
    return {
      ...(await createAgentSessionFromServices({
        services,
        sessionManager,
        sessionStartEvent,
        tools: [...tools],
        scopedModels,
      })),
      services,
      diagnostics: services.diagnostics,
    };
  };

  const runtime = await createAgentSessionRuntime(createRuntime, {
    cwd,
    agentDir: opts.agentDir,
    sessionManager: sm,
  });

  const mode = new InteractiveMode(runtime, interactiveModeOptions(opts));
  forceDarkTheme(mode);
  // Start from a clean screen (after the first-run terms and the folder-trust prompt), like Claude Code.
  // Screen only, not scrollback: startup results printed earlier (e.g. guest claim code) stay reachable by scrolling up.
  const pinBottom = Boolean(process.stdin.isTTY && process.stdout.isTTY && !process.env.CI);
  installPiPatches(mode, {
    opts,
    auth,
    cwd,
    runtime: runtime as { session?: { model?: { id?: string; name?: string; provider?: string } } },
    onLogin,
    getCredentialIssuer: () => credentialIssuer,
    bigTurn,
    bottomPin: pinBottom,
  });
  if (pinBottom) process.stdout.write("\x1b[2J\x1b[H");

  // Load Gravity after the SDK/runtime are set up, overlapping TUI init; /ads/next still
  // awaits whenReady before building headers if this has not finished yet.
  void opts.getGravityContext?.whenReady?.();
  // InteractiveMode.shutdown() calls process.exit(0) directly; run the end-of-session card and
  // telemetry before the real exit, after the TUI has restored the terminal.
  if (opts.onSessionEnd) {
    const modeShutdown = (mode as unknown as { shutdown?: (options?: unknown) => Promise<void> }).shutdown;
    if (typeof modeShutdown === "function") {
      const originalShutdown = modeShutdown.bind(mode);
      const realExit = process.exit.bind(process);
      let endHandled = false;
      (mode as unknown as { shutdown?: (options?: unknown) => Promise<void> }).shutdown = async (options?: unknown) => {
        process.exit = ((code?: number) => {
          if (endHandled) return realExit(code);
          endHandled = true;
          process.exit = realExit;
          const finish = () => realExit(code);
          void Promise.resolve()
            .then(() => opts.onSessionEnd?.(sm.getSessionId()))
            .catch(() => {})
            .finally(finish);
        }) as typeof process.exit;
        try {
          await originalShutdown(options);
        } catch (err) {
          process.exit = realExit;
          throw err;
        }
      };
    }
  }
  await mode.run();
  return sm.getSessionId();
}
