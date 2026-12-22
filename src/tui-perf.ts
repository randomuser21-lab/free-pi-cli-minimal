// TUI idle CPU and spinner-frame render optimizations (#1932, #2283):
// 1. Keep chatContainer clean across StatusIndicator-only spinner ticks (80ms) and working-message
//    updates (1s) so spinner animation never walks or re-renders unchanged transcript rows.
// 2. Unref Loader animation intervals and stop orphaned working spinners / terminal progress timers
//    when a turn settles.
// 3. Disable pi FooterDataProvider's polling watchFile / infinite fs.watch retry loops (which spin
//    or wake the event loop while idle on Termux/Android/WSL); refresh branch on turn_end instead.
import { Loader, TuiAltScreen, TuiMainScreen } from "@earendil-works/pi-tui";
import type { RetryCollapseHandle } from "./retry-failed-line";
import { setStreamingDeferredRender } from "./stream-perf";

const LOADER_PATCHED = Symbol.for("free-pi.loader-perf");
const TUI_PATCHED = Symbol.for("free-pi.tui-perf");
const MESSAGE_UPDATE_COALESCE_MS = 80;
/** Slower working spinner: ~2 points less CPU while waiting for the model (R7). */
export const WORKING_SPINNER_INTERVAL_MS = 240;

let statusOnlyDepth = 0;
let tailDepth = 0;
const dirtyListeners = new WeakMap<object, Set<(tailOnly?: boolean) => void>>();

function registerDirtyListener(tui: object | undefined, markDirty: (tailOnly?: boolean) => void): void {
  if (!tui || typeof tui !== "object") return;
  let set = dirtyListeners.get(tui);
  if (!set) {
    set = new Set();
    dirtyListeners.set(tui, set);
  }
  set.add(markDirty);
}

function notifyDirty(tui: object | undefined, tailOnly = tailDepth > 0): void {
  if (!tui || typeof tui !== "object") return;
  const set = dirtyListeners.get(tui);
  if (!set) return;
  for (const fn of set) fn(tailOnly);
}

function patchLoaderPrototype(): void {
  const proto = Loader.prototype as unknown as Record<symbol, boolean> & {
    restartAnimation?: () => void;
    updateDisplay?: () => void;
    intervalId?: { unref?: () => void } | null;
  };
  if (proto[LOADER_PATCHED]) return;
  proto[LOADER_PATCHED] = true;

  const origRestart = proto.restartAnimation;
  if (typeof origRestart === "function") {
    proto.restartAnimation = function (this: typeof proto) {
      origRestart.call(this);
      this.intervalId?.unref?.();
    };
  }

  const origUpdate = proto.updateDisplay;
  if (typeof origUpdate === "function") {
    proto.updateDisplay = function (this: object) {
      // StatusIndicator (border/status spinner) never lives inside chatContainer; BashExecutionComponent's
      // plain Loader does, so only StatusIndicator updates skip marking the transcript dirty.
      const isStatusIndicator = typeof (this as { renderInBorder?: unknown }).renderInBorder === "function";
      if (!isStatusIndicator) return origUpdate.call(this);
      statusOnlyDepth++;
      try {
        return origUpdate.call(this);
      } finally {
        statusOnlyDepth--;
      }
    };
  }
}

function patchTuiBasePrototypes(): void {
  const candidates = new Set<object>();
  for (const cls of [TuiAltScreen, TuiMainScreen]) {
    const base = Object.getPrototypeOf(cls.prototype) as object | null;
    if (base && base !== Object.prototype) candidates.add(base);
    candidates.add(cls.prototype);
  }
  for (const proto of candidates) {
    const p = proto as Record<symbol, boolean> & {
      requestRender?: (force?: boolean) => void;
      requestImmediateRender?: () => void;
      renderNow?: (force?: boolean) => void;
    };
    if (p[TUI_PATCHED]) continue;
    if (typeof p.requestRender !== "function") continue;
    p[TUI_PATCHED] = true;

    const origRequestRender = p.requestRender;
    p.requestRender = function (this: object, force = false) {
      if (force || statusOnlyDepth === 0) notifyDirty(this, !force && tailDepth > 0);
      return origRequestRender.call(this, force);
    };

    if (typeof p.requestImmediateRender === "function") {
      const origImmediate = p.requestImmediateRender;
      p.requestImmediateRender = function (this: object) {
        if (statusOnlyDepth === 0) notifyDirty(this);
        return origImmediate.call(this);
      };
    }

    if (typeof p.renderNow === "function") {
      const origRenderNow = p.renderNow;
      p.renderNow = function (this: object, force = false) {
        if (force || statusOnlyDepth === 0) notifyDirty(this);
        return origRenderNow.call(this, force);
      };
    }
  }
}

interface ModePerfShape {
  renderer?: object;
  switchTuiMode?: (...args: unknown[]) => unknown;
  footerDataProvider?: {
    clearGitWatchers?: () => void;
    setupGitWatcher?: () => void;
    refreshGitBranchAsync?: () => Promise<void> | void;
  };
  handleEvent?: (event: { type?: string }) => Promise<unknown> | unknown;
  session?: { isStreaming?: boolean; isCompacting?: boolean };
  activeStatusIndicator?: { kind?: string };
  setWorkingIndicator?: (options?: { intervalMs?: number; [key: string]: unknown }) => unknown;
  clearStatusIndicator?: (kind?: string) => void;
  ui?: { requestRender?: () => void; terminal?: { clearProgressInterval?: () => boolean } };
}

/**
 * Installs spinner dirty-rect isolation and idle CPU/watcher guards on an InteractiveMode instance.
 * Safe no-op when optional SDK fields are absent (e.g. minimal unit-test stubs).
 */
export function installTuiPerfGuards(mode: object, collapse?: RetryCollapseHandle): void {
  patchLoaderPrototype();
  patchTuiBasePrototypes();

  const m = mode as ModePerfShape;
  // R7: default the working spinner animation to 240 ms instead of 80 ms; SDK resets
  // the indicator with setWorkingIndicator() on session changes, so wrap the method.
  if (typeof m.setWorkingIndicator === "function") {
    const originalSetIndicator = m.setWorkingIndicator;
    const slowed = (options?: { intervalMs?: number; [key: string]: unknown }) =>
      originalSetIndicator.call(mode, {
        ...(options ?? {}),
        intervalMs: options?.intervalMs ?? WORKING_SPINNER_INTERVAL_MS,
      });
    m.setWorkingIndicator = slowed;
    slowed();
  }
  const markDirty = (tailOnly?: boolean) => collapse?.markDirty(tailOnly);
  if (collapse && m.renderer) {
    registerDirtyListener(m.renderer, markDirty);
    collapse.enableCleanTracking();
    if (typeof m.switchTuiMode === "function") {
      const origSwitch = m.switchTuiMode.bind(mode);
      m.switchTuiMode = (...args: unknown[]) => {
        const res = origSwitch(...args);
        collapse.markDirty();
        registerDirtyListener(m.renderer, markDirty);
        return res;
      };
    }
  }
  // A component update deferred by stream-perf after handleEvent returned must still request a frame.
  setStreamingDeferredRender(() => {
    tailDepth++;
    try {
      m.ui?.requestRender?.();
    } finally {
      tailDepth--;
    }
  });

  // Stop FooterDataProvider's watchFile stat-polling (250ms/1000ms) and infinite 5s fs.watch error retries;
  // refresh git branch on turn_end instead (matching header.ts).
  const fdp = m.footerDataProvider;
  if (fdp) {
    fdp.clearGitWatchers?.();
    if (typeof fdp.setupGitWatcher === "function") {
      fdp.setupGitWatcher = () => {};
    }
  }

  if (typeof m.handleEvent === "function") {
    const origHandleEvent = m.handleEvent.bind(mode);
    const dispatch = async (event: { type?: string }) => {
      const tail = event?.type === "message_update" || event?.type === "tool_execution_update";
      if (tail) tailDepth++;
      let pendingResult: Promise<unknown> | unknown;
      try {
        pendingResult = origHandleEvent(event);
      } finally {
        if (tail) tailDepth--;
      }
      const res = await pendingResult;
      if (event?.type === "turn_end") {
        void Promise.resolve(fdp?.refreshGitBranchAsync?.()).catch(() => {});
      } else if (event?.type === "agent_end" || event?.type === "agent_settled") {
        if (!m.session?.isStreaming && !m.session?.isCompacting) {
          if (m.activeStatusIndicator?.kind === "working") {
            m.clearStatusIndicator?.("working");
          }
          m.ui?.terminal?.clearProgressInterval?.();
        }
      }
      return res;
    };
    // Coalesce streaming message updates to one frame per 80 ms, keeping only the latest full message.
    // Any other event flushes the pending update first so ordering with message_end/tool events is preserved.
    let pendingUpdate: { type?: string } | undefined;
    let flushTimer: ReturnType<typeof setTimeout> | undefined;
    let lastUpdateFlush = -Infinity;
    const clearFlushTimer = () => {
      if (flushTimer !== undefined) {
        clearTimeout(flushTimer);
        flushTimer = undefined;
      }
    };
    const flushUpdate = () => {
      clearFlushTimer();
      const event = pendingUpdate;
      pendingUpdate = undefined;
      if (!event) return undefined;
      lastUpdateFlush = performance.now();
      return dispatch(event);
    };
    m.handleEvent = (event: { type?: string }) => {
      if (event?.type !== "message_update") {
        if (!pendingUpdate) return dispatch(event);
        const flushed = flushUpdate();
        const result = dispatch(event);
        return Promise.resolve(flushed).then(
          () => result,
          () => result,
        );
      }
      pendingUpdate = event;
      const elapsed = performance.now() - lastUpdateFlush;
      if (elapsed >= MESSAGE_UPDATE_COALESCE_MS) return flushUpdate();
      if (flushTimer === undefined) {
        flushTimer = setTimeout(() => {
          flushTimer = undefined;
          const work = flushUpdate();
          if (work) void Promise.resolve(work).catch(() => {});
        }, MESSAGE_UPDATE_COALESCE_MS - elapsed);
        (flushTimer as unknown as { unref?: () => void }).unref?.();
      }
      return undefined;
    };
  }
}

/** Test seam: exposes whether a StatusIndicator-only update is currently suppressing transcript invalidation. */
export function isStatusOnlyRenderActive(): boolean {
  return statusOnlyDepth > 0;
}
