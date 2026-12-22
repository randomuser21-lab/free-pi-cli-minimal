import { createLineClamp } from "./footer-align";

// pi prints "Error: Retry failed after N attempts: <cause>" when automatic retries run out, directly under the
// inline error it already showed for the last attempt. The cause is always kept: the tool view cuts error rows at
// terminal width, so the first line may not have shown all of it.
const RETRY_FAILED = /^Retry failed after (\d+) attempts?: ([\s\S]*)$/;
// This file also rewords pi's own warnings that name "pi" (users run free-pi-cli and have no pi binary).
const CRASH_WARNING = /^\S+ crashed on /;
const PRODUCT = "free-pi-cli";

type Child = { build?: () => string };
type Mode = {
  showError: (msg: string) => void;
  showWarning: (msg: string) => void;
  renderProjectTrustWarningIfNeeded?: () => void;
  chatContainer?: { children?: Child[] };
  session?: { model?: { provider?: string } };
};

export function installRetryFailedLine(mode: object): void {
  const m = mode as Mode;
  const original = m.showError.bind(m);
  m.showError = (msg: string) => {
    const hit = typeof msg === "string" ? RETRY_FAILED.exec(msg) : null;
    if (!hit) return original(msg);
    const [, n, cause = ""] = hit;
    if (cause === "Retry cancelled") return m.showWarning("Retry cancelled.");
    const tries = `${n} ${n === "1" ? "try" : "tries"}`;
    m.showWarning(`Gave up after ${tries}: ${cause}`);
  };

  const warn = m.showWarning.bind(m);
  m.showWarning = (msg: string) =>
    warn(typeof msg === "string" ? msg.replace(CRASH_WARNING, `${PRODUCT} crashed on `) : msg);

  // These notices are added straight to the chat (not through showWarning); reword the new line's text builder.
  for (const name of ["renderProjectTrustWarningIfNeeded"] as const) {
    const orig = m[name]?.bind(m);
    if (!orig) continue;
    m[name] = () => {
      const before = m.chatContainer?.children?.length ?? 0;
      orig();
      for (const child of m.chatContainer?.children?.slice(before) ?? []) {
        const build = child.build;
        if (typeof build === "function") child.build = () => reword(build.call(child));
      }
    };
  }
}

function reword(text: string): string {
  return text.replace(/restart pi\./, `restart ${PRODUCT}.`);
}

/** Rewords remaining upstream "pi" wording in runtime notices (13-7). */
export function installPiWording(mode: object): void {
  const m = mode as {
    showStatus?: (msg: string) => void;
    showWarning?: (msg: string) => void;
    getCrashExtensionHint?: (error: unknown) => string | undefined;
  };
  const polish = (text: string): string =>
    text
      .replace(/\bThe pi installation\b/g, `The ${PRODUCT} installation`)
      .replace(/\bpi was updated to\b/g, `${PRODUCT} was updated to`)
      .replace(/\bRestart pi\./g, `Restart ${PRODUCT}.`)
      .replace(/\bPi works best with csi-u\b/g, `${PRODUCT} works best with csi-u`)
      .replace(/`pi config`/g, `\`${PRODUCT} --help\``)
      .replace(/`pi -ne`/g, `\`${PRODUCT} -ne\``);
  for (const name of ["showStatus", "showWarning"] as const) {
    const orig = m[name];
    if (typeof orig !== "function") continue;
    m[name] = (msg: string) => orig.call(mode, typeof msg === "string" ? polish(msg) : msg);
  }
  const hint = m.getCrashExtensionHint;
  if (typeof hint === "function") {
    m.getCrashExtensionHint = (error: unknown) => {
      const text = hint.call(mode, error);
      return typeof text === "string" ? polish(text) : text;
    };
  }
}

// pi prints one "Error: <cause>" row per failed attempt while it retries, so one outage shows the same line four
// times. Display only: the chat keeps every message, and pi's retry decisions are untouched. A run of failed
// assistant messages with the same error (nothing else between them but blank spacers) is drawn once, as its last
// row with a dim "×N".
type ErrorLike = {
  lastMessage?: { stopReason?: string; errorMessage?: string; content?: Array<{ type: string; text?: string }> };
};
type Drawable = { render(w: number): string[] };

/** The error a child shows when it is a failed assistant message with nothing else in it; undefined otherwise. */
function bareError(child: unknown): string | undefined {
  const msg = (child as ErrorLike).lastMessage;
  if (msg?.stopReason !== "error") return undefined;
  // Same as pi's view: empty text and empty thinking blocks draw nothing.
  const visible = (msg.content ?? []).some((c) =>
    c.type === "text"
      ? (c.text ?? "").trim() !== ""
      : c.type === "thinking"
        ? ((c as { thinking?: string }).thinking ?? "").trim() !== ""
        : true,
  );
  return visible ? undefined : msg.errorMessage || "Unknown error";
}

/** Children to draw: repeated identical bare errors collapse into the run's last one, paired with the run length. */
export function collapseRepeatedErrors<T>(
  children: T[],
  isSpacer: (c: T) => boolean,
): Array<{ child: T; count: number }> {
  const out: Array<{ child: T; count: number }> = [];
  let run: { err: string; count: number; index: number } | undefined; // index into `out` of the run's error row
  let pending: T[] = []; // spacers after the run's last error, held until we know whether the run goes on
  for (const child of children) {
    if (run && isSpacer(child)) {
      pending.push(child);
      continue;
    }
    const err = bareError(child);
    if (run && err !== undefined && err === run.err) {
      run.count++;
      out[run.index] = { child, count: run.count };
      pending = [];
      continue;
    }
    for (const s of pending) out.push({ child: s, count: 1 });
    pending = [];
    run = err !== undefined ? { err, count: 1, index: out.length } : undefined;
    out.push({ child, count: 1 });
  }
  for (const s of pending) out.push({ child: s, count: 1 });
  return out;
}

/** Appends a dim "×N" to the last non-empty line, or on its own line when it would not fit the width. */
export function withCount(lines: string[], count: number, width: number, fits: (line: string) => number): string[] {
  const mark = `\x1b[2m×${count}\x1b[22m`;
  const i = lines.map((l) => l.replace(/\x1b\[[0-9;]*m/g, "").trim() !== "").lastIndexOf(true);
  if (i < 0) return lines;
  const line = lines[i]!.replace(/\s+$/, "");
  if (fits(line) + 1 + String(count).length + 1 <= width)
    return [...lines.slice(0, i), `${line} ${mark}`, ...lines.slice(i + 1)];
  return [...lines.slice(0, i + 1), ` ${mark}`, ...lines.slice(i + 1)];
}

/** Optional per-child cache key (chat-cache.ts): equal keys mean equal lines; undefined means draw it every frame. */
export type CacheKey = { key(child: object): unknown[] | undefined; same(a: unknown[], b: unknown[]): boolean };

export interface RetryCollapseHandle {
  /** Marks the cached transcript snapshot dirty so the next render re-evaluates children (tail-only keeps the offscreen prefix). */
  markDirty(tailOnly?: boolean): void;
  /** Enables O(1) reuse of the last rendered chat transcript while clean (spinner-only frames). */
  enableCleanTracking(): void;
}

export interface TranscriptWindowOptions {
  /** Keep rendered lines only around the viewport; offscreen rows keep their height and re-render on scroll. */
  window?: boolean;
  /** Extra rows kept above/below the viewport. */
  margin?: number;
  /** Extra rows kept above the viewport when scrolled up, covering document children before the chat. */
  headerSlack?: number;
}

interface TranscriptViewport {
  followEnd: boolean;
  height: number;
  scrollTop: number;
}

interface ChildMetric {
  key: unknown[] | undefined;
  height: number;
  checkedAt: number;
}

/** Clears a chat child's rendered-line caches without calling invalidate() (which would rebuild the child). */
function dropRenderCaches(root: unknown, seen = new WeakSet<object>()): void {
  if (!root || typeof root !== "object" || seen.has(root)) return;
  seen.add(root);
  const o = root as Record<string, unknown> & { children?: unknown[]; child?: unknown; component?: unknown };
  if ("cachedLines" in o) {
    o.cachedLines = undefined;
    o.cachedWidth = undefined;
    o.cachedText = undefined;
  }
  if ("cache" in o) {
    const cache = o.cache as Record<string, unknown> | undefined;
    if (cache && typeof cache === "object") {
      if ("rawContent" in cache) cache.rawContent = "";
      if ("newlines" in cache) cache.newlines = 0;
      if ("hasNonNewline" in cache) cache.hasNonNewline = false;
      if (Array.isArray(cache.normalizedLines)) cache.normalizedLines = [];
      if (Array.isArray(cache.highlightedLines)) cache.highlightedLines = [];
      if ("highlighted" in cache) cache.highlighted = undefined;
      if ("highlightKey" in cache) cache.highlightKey = undefined;
    }
  }
  if (Array.isArray(o.children)) for (const child of o.children) dropRenderCaches(child, seen);
  if (o.child) dropRenderCaches(o.child, seen);
  if (o.component) dropRenderCaches(o.component, seen);
}

export function installRetryErrorCollapse(
  mode: object,
  isSpacer: (c: unknown) => boolean,
  widthOf: (line: string) => number,
  cache?: CacheKey,
  windowOpts?: TranscriptWindowOptions,
): RetryCollapseHandle | undefined {
  const c = (
    mode as {
      chatContainer?: Drawable & {
        children: unknown[];
        mouseLayout?: unknown;
        invalidate?: () => void;
        addChild?: (child: unknown) => void;
        removeChild?: (child: unknown) => void;
        clear?: () => void;
      };
    }
  ).chatContainer;
  if (!c) return undefined;
  let drawn = new WeakMap<object, { key: unknown[]; count: number; lines: string[] }>();
  let metrics = new WeakMap<object, ChildMetric>();
  let renderedChildren = new WeakSet<object>();
  // Row offsets of OSC 133;A prompt-start markers per rendered child, so windowed blank rows keep Ctrl+Up/Down navigation.
  const promptRows = new WeakMap<object, number[]>();
  const PROMPT_MARKER = "\x1b]133;A\x07";
  const PROMPT_START = /^\x1b\]133;A(?:\x07|\x1b\\)/;
  const rememberPromptRows = (child: object, out: string[]) => {
    let rows: number[] | undefined;
    for (let i = 0; i < out.length; i++) {
      if (PROMPT_START.test(out[i] ?? "")) (rows ??= []).push(i);
    }
    if (rows) promptRows.set(child, rows);
    else promptRows.delete(child);
  };
  let lastWidth = -1;
  let trackClean = false;
  let clean = false;
  let cachedLines: string[] = [];
  let cachedLayout: Array<{ component: unknown; height: number }> = [];
  let lastChildCount = -1;
  let lastViewportKey = "";
  const windowEnabled = Boolean(windowOpts?.window);
  const windowMargin = Math.max(0, windowOpts?.margin ?? 64);
  const headerSlack = Math.max(windowMargin, windowOpts?.headerSlack ?? 512);
  let fullDirty = true;
  let skipBefore = 0;
  let prevLayout: Array<{ component: unknown; height: number }> = [];
  const layoutOffset = (entries: ReadonlyArray<{ height: number }>, index: number): number => {
    let offset = 0;
    for (let i = 0; i < index; i++) offset += entries[i]!.height;
    return offset;
  };
  const markDirty = (tailOnly = false) => {
    clean = false;
    if (!tailOnly) fullDirty = true;
  };
  for (const fn of ["invalidate", "addChild", "removeChild", "clear"] as const) {
    const orig = c[fn];
    if (typeof orig === "function") {
      c[fn] = function (this: unknown, ...args: unknown[]) {
        clean = false;
        if (fn !== "addChild") fullDirty = true;
        return (orig as (...a: unknown[]) => unknown).apply(this, args);
      } as never;
    }
  }
  const readViewport = (): TranscriptViewport | undefined => {
    if (!windowEnabled) return undefined;
    const m = mode as {
      transcriptScrollView?: {
        currentViewportHeight?: number;
        currentScrollTop?: number;
        scrollTop?: number;
        followingEnd?: boolean;
      };
      ui?: { terminal?: { rows?: number } };
      renderer?: {
        mode?: string;
        activeSearch?: unknown;
        selectionAnchor?: unknown;
        selectionFocus?: unknown;
        hasActiveSelection?: () => boolean;
      };
    };
    const sv = m.transcriptScrollView;
    if (!sv) return undefined;
    const renderer = m.renderer;
    // Only the fullscreen viewport renderer scrolls a window; regular mode draws the whole transcript in its own buffer.
    if (renderer && renderer.mode !== undefined && renderer.mode !== "fullscreen") return undefined;
    // Search indexes and copied selections need the complete transcript; fall back to full rendering while they are active.
    // A single click leaves anchor and focus on the same point without selecting anything; only a real range disables
    // the viewport window (a click used to force a full transcript render and leave it off until the selection cleared).
    const selectionActive = (() => {
      if (!renderer) return false;
      if (typeof renderer.hasActiveSelection === "function") return renderer.hasActiveSelection();
      const anchor = renderer.selectionAnchor as { row?: number; col?: number; scrollView?: unknown } | undefined;
      const focus = renderer.selectionFocus as { row?: number; col?: number; scrollView?: unknown } | undefined;
      if (!anchor || !focus) return Boolean(anchor || focus);
      if (anchor === focus) return false;
      return anchor.row !== focus.row || anchor.col !== focus.col || anchor.scrollView !== focus.scrollView;
    })();
    if (renderer && (renderer.activeSearch || selectionActive)) return undefined;
    const rows = m.ui?.terminal?.rows ?? process.stdout.rows ?? 24;
    const height =
      typeof sv.currentViewportHeight === "number" && sv.currentViewportHeight > 0
        ? Math.floor(sv.currentViewportHeight)
        : Math.floor(rows);
    if (!(height > 0)) return undefined;
    const scrollTop =
      typeof sv.currentScrollTop === "number"
        ? sv.currentScrollTop
        : typeof sv.scrollTop === "number"
          ? sv.scrollTop
          : 0;
    return { followEnd: sv.followingEnd === true, height, scrollTop };
  };
  const viewportKey = (): string => {
    const vp = readViewport();
    return vp ? `${vp.followEnd ? "end" : "top"}:${vp.followEnd ? 0 : vp.scrollTop}:${vp.height}` : "";
  };
  // Uncached children (a spinner row, a custom message) are drawn every frame; their stable lines are measured once.
  const { clamp, clear: clearClamp } = createLineClamp();
  const drawChild = (o: object & Drawable, count: number, w: number, applyClamp: boolean): string[] => {
    const raw = count > 1 ? withCount(o.render(w), count, w, widthOf) : o.render(w);
    return applyClamp ? clamp(raw, w) : raw;
  };
  c.render = (w: number) => {
    const all = c.children;
    const currentViewportKey = windowEnabled ? viewportKey() : "";
    if (
      trackClean &&
      clean &&
      w === lastWidth &&
      all.length === lastChildCount &&
      (!windowEnabled || currentViewportKey === lastViewportKey)
    ) {
      c.mouseLayout = { width: w, children: cachedLayout };
      return cachedLines;
    }
    if (w !== lastWidth) {
      // A resize redraws everything at the new width.
      drawn = new WeakMap();
      metrics = new WeakMap();
      renderedChildren = new WeakSet();
      clearClamp();
      fullDirty = true;
    }
    lastWidth = w;
    const beforeLen = all.length;
    const viewport = readViewport();
    const layout: Array<{ component: unknown; height: number }> = [];
    let lines: string[];

    if (!viewport) {
      // Full render: draw like pi's Container.render over the live child list. A hidden child takes no rows; the mouse
      // layout keeps every child, so clicks still reach the right one.
      const plan = collapseRepeatedErrors(all, isSpacer);
      const counts = new Map(plan.map((p) => [p.child, p.count]));
      const hidden = new Set(all.filter((x) => !counts.has(x)));
      lines = [];
      for (const child of all) {
        let out: string[] = [];
        if (!hidden.has(child)) {
          const count = counts.get(child) ?? 1;
          const o = child as object & Drawable;
          const key = cache?.key(o);
          const hit = key && drawn.get(o);
          if (hit && hit.count === count && cache!.same(hit.key, key!)) {
            out = hit.lines;
            renderedChildren.add(o);
          } else {
            // Clamped here, per child, so a cached child is not measured again every frame (footer-align skips the chat).
            out = drawChild(o, count, w, true);
            // Keyed after the draw: the draw itself may change what the key reads (the fold adopts and counts rows).
            const after = cache?.key(o);
            if (after) drawn.set(o, { key: after, count, lines: out });
            else drawn.delete(o);
            renderedChildren.add(o);
          }
          const afterKey = cache?.key(o);
          metrics.set(o, { key: afterKey, height: out.length, checkedAt: Date.now() });
          rememberPromptRows(o, out);
        }
        layout.push({ component: child, height: out.length });
        for (const l of out) lines.push(l);
      }
      prevLayout = layout;
      skipBefore = 0;
      fullDirty = true;
    } else {
      // Windowed render: keep only rows near the viewport. Offscreen children keep their raw component (for
      // scrolling, selection, re-rendering) and a cached height, but their rendered line strings and line caches
      // are released. New/stale children are measured first, then only the visible window is materialized.
      const sameViewport = !windowEnabled || currentViewportKey === lastViewportKey;
      // Reuse the heights of the unchanged offscreen prefix on streaming/tail updates: only the last rows can change,
      // and the last 32 children are always re-checked. Any invalidate/remove/clear/scroll/resize disables the skip.
      let skip = !fullDirty && sameViewport ? Math.min(skipBefore, prevLayout.length, Math.max(0, all.length - 32)) : 0;
      // A repeated-error run may cross the skip boundary; start that run from its first child so its count stays exact.
      if (skip > 0) {
        const atBoundary = (i: number) => bareError(all[i]) !== undefined || isSpacer(all[i]);
        if (atBoundary(skip - 1) || atBoundary(skip)) {
          let start = skip;
          while (start > 0 && atBoundary(start - 1)) start--;
          const boundaryErr = bareError(all[skip]) ?? bareError(all[skip - 1]);
          if (boundaryErr !== undefined) {
            while (start > 0 && (isSpacer(all[start - 1]) || bareError(all[start - 1]) === boundaryErr)) start--;
          }
          skip = start;
        }
      }
      const tailChildren = skip > 0 ? all.slice(skip) : all;
      const plan = collapseRepeatedErrors(tailChildren, isSpacer);
      // Children folded into a later row of their run. A child added while the chat draws is not in the plan and is drawn.
      const counts = new Map(plan.map((p) => [p.child, p.count]));
      const hidden = new Set(tailChildren.filter((x) => !counts.has(x)));
      interface Entry {
        child: object;
        hidden: boolean;
        count: number;
        height: number;
        beforeKey?: unknown[];
        tempLines?: string[];
        drawnKey?: unknown[];
      }
      const entries: Entry[] = [];
      const nowMs = Date.now();
      const keepTempFrom = Math.max(0, all.length - 32);
      for (let idx = skip; idx < all.length; idx++) {
        const child = all[idx]!;
        if (hidden.has(child)) {
          entries.push({ child, hidden: true, count: 0, height: 0 });
          continue;
        }
        const count = counts.get(child) ?? 1;
        const o = child as object & Drawable;
        const beforeKey = cache?.key(o);
        const metric = metrics.get(o);
        const metricValid = Boolean(
          metric &&
            (beforeKey === undefined
              ? metric.key === undefined
              : metric.key !== undefined && cache!.same(metric.key, beforeKey)),
        );
        const nearEnd = idx >= keepTempFrom;
        const uncachedStale = beforeKey === undefined && !nearEnd && metricValid && nowMs - metric!.checkedAt >= 1000;
        if (metricValid && !(beforeKey === undefined && nearEnd) && !uncachedStale) {
          metric!.checkedAt = nowMs;
          entries.push({ child, hidden: false, count, height: metric!.height, beforeKey });
          continue;
        }
        const raw = drawChild(o, count, w, false);
        const height = raw.length;
        if (nearEnd) {
          // Likely visible at the bottom (new message, active tool): keep its lines temporarily for phase B.
          rememberPromptRows(child, raw);
          entries.push({ child, hidden: false, count, height, beforeKey, tempLines: raw, drawnKey: cache?.key(o) });
        } else {
          // Stale offscreen row: measure its new height, then release the rendered strings immediately.
          dropRenderCaches(o);
          renderedChildren.delete(o);
          drawn.delete(o);
          metrics.set(o, { key: cache?.key(o), height, checkedAt: nowMs });
          entries.push({ child, hidden: false, count, height, beforeKey: cache?.key(o) });
        }
      }

      let totalHeight = 0;
      for (let i = 0; i < skip; i++) {
        const entry = prevLayout[i]!;
        layout.push(entry);
        totalHeight += entry.height;
      }
      const prefixHeight = totalHeight;
      for (const e of entries) totalHeight += e.height;
      let visTop = 0;
      let visBottom = totalHeight;
      if (viewport.followEnd) {
        visTop = Math.max(0, totalHeight - viewport.height - windowMargin);
      } else {
        // Clamp first: after a big collapse/refold the scroll position can exceed the new total height, which used
        // to leave the whole viewport blank until the next unrelated render.
        const maxScrollTop = Math.max(0, totalHeight - viewport.height);
        const scrollTop = Math.min(Math.max(0, viewport.scrollTop), maxScrollTop);
        visTop = Math.max(0, scrollTop - headerSlack - windowMargin);
        visBottom = Math.min(totalHeight, scrollTop + viewport.height + windowMargin);
      }

      lines = new Array<string>(prefixHeight).fill("");
      // Re-emit prompt-start markers inside the unmaterialized prefix so Ctrl+Up/Down still find those prompts.
      for (let i = 0; i < skip && i < prevLayout.length; i++) {
        const entry = prevLayout[i]!;
        const rows = promptRows.get(entry.component as object);
        if (!rows) continue;
        const base = layoutOffset(prevLayout, i);
        for (const row of rows) {
          if (row < entry.height) lines[base + row] = PROMPT_MARKER;
        }
      }
      let y = prefixHeight;
      let firstVisible = -1;
      let evicted = false;
      let heightChanged = false;
      for (const e of entries) {
        const { child, count, hidden: isHidden } = e;
        const height = e.height;
        const childIndex = layout.length;
        if (isHidden) {
          layout.push({ component: child, height: 0 });
          if (drawn.has(child)) drawn.delete(child);
          if (renderedChildren.has(child)) {
            dropRenderCaches(child);
            renderedChildren.delete(child);
            evicted = true;
          }
          const metric = metrics.get(child);
          if (metric) {
            if (cache) metric.key = cache.key(child);
            metric.checkedAt = nowMs;
          }
          continue;
        }
        const visible = height > 0 && y < visBottom && y + height > visTop;
        if (visible) {
          if (firstVisible < 0) firstVisible = childIndex;
          const o = child as object & Drawable;
          let out: string[];
          if (e.tempLines) {
            out = clamp(e.tempLines, w);
            const after = e.drawnKey;
            if (after) drawn.set(o, { key: after, count, lines: out });
            else drawn.delete(o);
            metrics.set(o, { key: after, height: out.length, checkedAt: nowMs });
            renderedChildren.add(o);
          } else {
            const key = cache?.key(o);
            const hit = key && drawn.get(o);
            if (hit && hit.count === count && cache!.same(hit.key, key!)) {
              out = hit.lines;
              renderedChildren.add(o);
              const metric = metrics.get(o);
              if (metric) {
                metric.height = out.length;
                metric.checkedAt = nowMs;
              }
            } else {
              out = drawChild(o, count, w, true);
              const after = cache?.key(o);
              if (after) drawn.set(o, { key: after, count, lines: out });
              else drawn.delete(o);
              metrics.set(o, { key: after, height: out.length, checkedAt: nowMs });
              renderedChildren.add(o);
            }
          }
          rememberPromptRows(child, out);
          const actualHeight = out.length;
          if (actualHeight !== height) heightChanged = true;
          layout.push({ component: child, height: actualHeight });
          for (const line of out) lines.push(line);
          y += actualHeight;
        } else {
          const hadLines = drawn.has(child) || renderedChildren.has(child);
          if (e.tempLines || hadLines) {
            // Offscreen: drop the rendered lines and component line caches; height stays cached for scrolling.
            if (drawn.has(child)) drawn.delete(child);
            dropRenderCaches(child);
            renderedChildren.delete(child);
            if (hadLines) evicted = true;
            const metric = metrics.get(child);
            if (metric) {
              metric.height = height;
              metric.checkedAt = nowMs;
              if (e.tempLines) metric.key = e.drawnKey;
              else if (cache) metric.key = cache.key(child);
            } else {
              metrics.set(child, { key: e.tempLines ? e.drawnKey : cache?.key(child), height, checkedAt: nowMs });
            }
          }
          layout.push({ component: child, height });
          const markerRows = promptRows.get(child);
          for (let i = 0; i < height; i++) lines.push(markerRows?.includes(i) ? PROMPT_MARKER : "");
          y += height;
        }
      }
      if (evicted) clearClamp();
      if (heightChanged) clean = false;
      prevLayout = layout;
      skipBefore = Math.max(firstVisible, 0);
      fullDirty = false;
    }

    c.mouseLayout = { width: w, children: layout };
    cachedLines = lines;
    cachedLayout = layout;
    lastChildCount = all.length;
    lastViewportKey = currentViewportKey;
    if (trackClean && all.length === beforeLen) clean = true;
    return lines;
  };
  (c.render as { clampsWidth?: boolean }).clampsWidth = true;
  return {
    markDirty,
    enableCleanTracking: () => {
      trackClean = true;
    },
  };
}
