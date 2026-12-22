// Streaming render performance for assistant messages.
//
// - Throttle AssistantMessageComponent.updateContent while a response streams (every 80 ms
//   instead of every token) and flush immediately on the final update.
// - While streaming, replace pi's Markdown children with a block-caching renderer: completed
//   markdown blocks are rendered once, the growing active tail uses a cheap path, and long code
//   fences are not syntax-highlighted until the final message lands. The final updateContent
//   (isStreaming=false) uses pi's normal Markdown renderer for exact output.
import { AssistantMessageComponent } from "@earendil-works/pi-coding-agent";
import type { DefaultTextStyle, MarkdownOptions, MarkdownTheme } from "@earendil-works/pi-tui";
import { Markdown, MouseRegion, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

export const STREAM_RENDER_INTERVAL_MS = 80;
export const FAST_TAIL_CHARS = 4000;

const STREAM_PATCH = Symbol.for("free-pi.stream-render-perf");
const MERMAID_GUARD = Symbol.for("free-pi.mermaid-markdown-guard");
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const LIST_ITEM_RE = /^( {0,3})([-*+]|\d+[.)])([ \t]+)/;
function matchFence(line: string): RegExpExecArray | null {
  const match = FENCE_RE.exec(line);
  if (!match) return null;
  // Backtick fence info strings may not contain a backtick (CommonMark), e.g. "```js``` is the tag".
  if (match[1]![0] === "`" && (match[2] ?? "").includes("`")) return null;
  return match;
}
function hasReferenceLinks(text: string): boolean {
  return /^ {0,3}\[[^\]\n]+\]:\s*\S/m.test(text) || /\]\[[^\]\n]*\]/.test(text);
}
function nextNonBlankLine(text: string, from: number): string | undefined {
  let pos = from;
  while (pos <= text.length) {
    const nl = text.indexOf("\n", pos);
    const end = nl === -1 ? text.length : nl;
    const line = text.slice(pos, end);
    if (line.trim() !== "") return line;
    if (nl === -1) return undefined;
    pos = nl + 1;
  }
  return undefined;
}

// The TUI wires this to mode.ui.requestRender(); a throttled component update that lands
// after handleEvent returned (a model pause) must still repaint the new text.
let deferredRenderRequest: (() => void) | undefined;

/** Called by the TUI perf guard so deferred streaming flushes schedule a frame. */
export function setStreamingDeferredRender(render: (() => void) | undefined): void {
  deferredRenderRequest = render;
}

/** Skips the SDK's mermaid lexer/reconstructor when the markdown has no mermaid block (common case). */
export function installMermaidFastPath(mode: object): void {
  const m = mode as {
    mermaidMarkdownTransformer?: ((md: string, context: unknown) => string) & { [MERMAID_GUARD]?: boolean };
  };
  const orig = m.mermaidMarkdownTransformer;
  if (typeof orig !== "function" || orig[MERMAID_GUARD]) return;
  const wrapped = ((md: string, context: unknown) => (/mermaid/i.test(md) ? orig.call(m, md, context) : md)) as ((
    md: string,
    context: unknown,
  ) => string) & {
    [MERMAID_GUARD]?: boolean;
  };
  wrapped[MERMAID_GUARD] = true;
  m.mermaidMarkdownTransformer = wrapped;
}

interface TimerHandle {
  unref?: () => void;
}

export interface StreamThrottleOptions {
  intervalMs?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => TimerHandle;
  clearTimer?: (timer: TimerHandle) => void;
}

export interface MarkdownLike {
  text: string;
  paddingX: number;
  paddingY: number;
  theme: MarkdownTheme;
  defaultTextStyle?: DefaultTextStyle;
  options?: MarkdownOptions;
  render(width: number): string[];
  invalidate?(): void;
}

export interface BlockCache {
  lines: Map<string, string[]>;
  fenceLines: Map<string, string[]>;
  last?: { text: string; width: number; style: string; lines: string[] };
}

export const newBlockCache = (): BlockCache => ({ lines: new Map(), fenceLines: new Map() });

interface StreamState {
  lastFlush: number;
  hasFlushed: boolean;
  timer?: TimerHandle;
  pending?: { message: unknown };
  cache: BlockCache;
  subCaches: Map<number, BlockCache>;
}

function splitStreamingBlocks(text: string): { blocks: string[]; tail: string } {
  const blocks: string[] = [];
  let blockStart = 0;
  let haveContent = false;
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;
  let inList = false;
  let inIndentedCode = false;
  let pos = 0;
  while (pos <= text.length) {
    const nl = text.indexOf("\n", pos);
    const end = nl === -1 ? text.length : nl;
    const line = text.slice(pos, end);
    const lineEnd = nl === -1 ? text.length : nl + 1;
    const fence = matchFence(line);
    if (fence) {
      const marker = fence[1]!;
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0]!;
        fenceLen = marker.length;
      } else if (
        marker[0] === fenceChar &&
        marker.length >= fenceLen &&
        line.slice(line.indexOf(marker) + marker.length).trim() === ""
      ) {
        inFence = false;
      }
      haveContent = true;
    } else if (!inFence && line.trim() === "") {
      if (haveContent) {
        // A blank line inside a loose list or an indented code block does not end the block.
        let continues = false;
        if (inList || inIndentedCode) {
          const next = nextNonBlankLine(text, lineEnd);
          if (next !== undefined) {
            if (inList) continues = LIST_ITEM_RE.test(next) || /^( {2,}|\t)\S/.test(next);
            else continues = /^( {4}|\t)\S/.test(next);
          }
        }
        if (!continues) {
          blocks.push(text.slice(blockStart, lineEnd));
          blockStart = lineEnd;
          haveContent = false;
          inList = false;
          inIndentedCode = false;
        }
      }
    } else if (line.trim() !== "") {
      haveContent = true;
      if (!inFence) {
        if (LIST_ITEM_RE.test(line)) {
          inList = true;
          inIndentedCode = false;
        } else if (/^( {4}|\t)\S/.test(line)) {
          if (!inList) inIndentedCode = true;
        } else {
          inList = false;
          inIndentedCode = false;
        }
      }
    }
    if (nl === -1) break;
    pos = nl + 1;
  }
  return { blocks, tail: text.slice(blockStart) };
}

function optionsWithoutTransform(source: MarkdownLike): MarkdownOptions | undefined {
  if (!source.options) return undefined;
  const { transform: _transform, ...rest } = source.options;
  return rest;
}

function renderWithMarkdown(text: string, source: MarkdownLike, width: number): string[] {
  const md = new Markdown(
    text,
    source.paddingX,
    source.paddingY,
    source.theme,
    source.defaultTextStyle,
    optionsWithoutTransform(source),
  );
  return md.render(width);
}

const themeIds = new WeakMap<object, number>();
let nextThemeId = 1;
function themeKey(theme: MarkdownLike["theme"]): string {
  if (!theme || typeof theme !== "object") return "";
  let id = themeIds.get(theme as object);
  if (id === undefined) {
    id = nextThemeId++;
    themeIds.set(theme as object, id);
  }
  return String(id);
}

function styleKey(source: MarkdownLike): string {
  const ds = source.defaultTextStyle;
  const dsKey = ds
    ? `${ds.color ? ds.color("x") : ""}${ds.bold ? "b" : ""}${ds.italic ? "i" : ""}${ds.strikethrough ? "s" : ""}${ds.underline ? "u" : ""}${ds.bgColor ? ds.bgColor("x") : ""}`
    : "-";
  return `${source.paddingX}|${source.paddingY}|${dsKey}|${themeKey(source.theme)}|${source.options?.renderLatex === false ? "0" : "1"}`;
}

function padLine(line: string, source: MarkdownLike, width: number): string {
  const margin = " ".repeat(source.paddingX);
  const withMargins = margin + line + margin;
  return withMargins + " ".repeat(Math.max(0, width - visibleWidth(withMargins)));
}

function padWrapped(rawLines: string[], source: MarkdownLike, width: number, contentWidth: number): string[] {
  const out: string[] = [];
  for (const line of rawLines) {
    const wrapped = wrapTextWithAnsi(line, contentWidth);
    if (wrapped.length === 0) out.push(padLine("", source, width));
    else for (const w of wrapped) out.push(padLine(w, source, width));
  }
  return out;
}

function applyDefaultStyle(text: string, source: MarkdownLike): string {
  const ds = source.defaultTextStyle;
  if (!ds) return text;
  let styled = text;
  if (ds.color) styled = ds.color(styled);
  if (ds.bold) styled = source.theme.bold(styled);
  if (ds.italic) styled = source.theme.italic(styled);
  if (ds.strikethrough) styled = source.theme.strikethrough(styled);
  if (ds.underline) styled = source.theme.underline(styled);
  return styled;
}

function openFenceInfo(tail: string): { lang: string; body: string } | undefined {
  const lines = tail.split("\n");
  const first = lines[0] ?? "";
  const match = matchFence(first);
  if (!match) return undefined;
  const marker = match[1]!;
  const ch = marker[0]!;
  const len = marker.length;
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!;
    const close = FENCE_RE.exec(line);
    if (
      close &&
      close[1]![0] === ch &&
      close[1]!.length >= len &&
      line.slice(line.indexOf(close[1]!) + close[1]!.length).trim() === ""
    ) {
      return undefined;
    }
  }
  const lang = (match[2] ?? "").trim().split(/\s+/)[0] ?? "";
  return { lang, body: lines.slice(1).join("\n") };
}

/** Wraps a long plain streaming line with pi-tui's exact width/grapheme logic. */
function fastWrapLine(text: string, width: number): string[] {
  if (!text) return [""];
  return wrapTextWithAnsi(text, width);
}

function cachedLines(cache: BlockCache, key: string, make: () => string[]): string[] {
  let lines = cache.fenceLines.get(key);
  if (!lines) {
    lines = make();
    cache.fenceLines.set(key, lines);
    if (cache.fenceLines.size > 20000) {
      const oldest = cache.fenceLines.keys().next().value;
      if (oldest !== undefined) cache.fenceLines.delete(oldest);
    }
  }
  return lines;
}

function renderOpenFence(
  fence: { lang: string; body: string },
  source: MarkdownLike,
  width: number,
  contentWidth: number,
  cache: BlockCache,
): string[] {
  const theme = source.theme;
  const indent = theme.codeBlockIndent ?? "  ";
  const base = `${width}\0${styleKey(source)}\0`;
  const open = cachedLines(cache, `${base}b:${fence.lang}`, () =>
    padWrapped([theme.codeBlockBorder(`\`\`\`${fence.lang}`)], source, width, contentWidth),
  );
  const close = cachedLines(cache, `${base}b:`, () =>
    padWrapped([theme.codeBlockBorder("```")], source, width, contentWidth),
  );
  const out = [...open];
  for (const line of fence.body.split("\n")) {
    out.push(
      ...cachedLines(cache, `${base}l:${line}`, () =>
        padWrapped([`${indent}${theme.codeBlock(line)}`], source, width, contentWidth),
      ),
    );
  }
  out.push(...close);
  return out;
}

function renderPlainTail(tail: string, source: MarkdownLike, width: number, contentWidth: number): string[] {
  const raw: string[] = [];
  for (const line of tail.split("\n")) {
    for (const wrapped of fastWrapLine(line, contentWidth)) raw.push(applyDefaultStyle(wrapped, source));
  }
  return raw.map((line) => padLine(line, source, width));
}

function renderTail(
  tail: string,
  source: MarkdownLike,
  width: number,
  contentWidth: number,
  cache: BlockCache,
): string[] {
  if (!tail || tail.trim() === "") return [];
  const fence = openFenceInfo(tail);
  if (fence) return renderOpenFence(fence, source, width, contentWidth, cache);
  if (tail.length <= FAST_TAIL_CHARS) return renderWithMarkdown(tail, source, width);
  return renderPlainTail(tail, source, width, contentWidth);
}

/** Render streaming markdown using the completed-block cache; exported for tests. */
export function renderStreamingMarkdown(source: MarkdownLike, width: number, cache: BlockCache): string[] {
  const style = styleKey(source);
  if (cache.last && cache.last.text === source.text && cache.last.width === width && cache.last.style === style) {
    return cache.last.lines;
  }
  if (source.paddingY !== 0 || source.defaultTextStyle?.bgColor || source.text.length < FAST_TAIL_CHARS) {
    const lines = source.render(width);
    cache.last = { text: source.text, width, style, lines };
    return lines;
  }
  const contentWidth = Math.max(1, width - source.paddingX * 2);
  const transformed = source.options?.transform ? source.options.transform(source.text, contentWidth) : source.text;
  if (!transformed || transformed.trim() === "") {
    cache.last = { text: source.text, width, style, lines: [] };
    return [];
  }
  if (hasReferenceLinks(transformed)) {
    const lines = source.render(width);
    cache.last = { text: source.text, width, style, lines };
    return lines;
  }
  const normalized = transformed.replace(/\r\n?/g, "\n").replace(/\t/g, "   ");
  const { blocks, tail } = splitStreamingBlocks(normalized);
  const out: string[] = [];
  for (const block of blocks) {
    const key = `${width}\0${style}\0${block}`;
    let lines = cache.lines.get(key);
    if (!lines) {
      lines = renderWithMarkdown(block, source, width);
      cache.lines.set(key, lines);
      if (cache.lines.size > 8000) {
        const oldest = cache.lines.keys().next().value;
        if (oldest !== undefined) cache.lines.delete(oldest);
      }
    }
    out.push(...lines);
  }
  out.push(...renderTail(tail, source, width, contentWidth, cache));
  const lines = out.length > 0 ? out : [""];
  cache.last = { text: source.text, width, style, lines };
  return lines;
}

class StreamingMarkdown {
  constructor(
    private readonly source: Markdown,
    private readonly cache: BlockCache,
  ) {}

  invalidate(): void {
    this.cache.lines.clear();
    this.cache.fenceLines.clear();
    this.cache.last = undefined;
    (this.source as unknown as MarkdownLike).invalidate?.();
  }

  render(width: number): string[] {
    return renderStreamingMarkdown(this.source as unknown as MarkdownLike, width, this.cache);
  }
}

type UpdateContent = (this: unknown, message: unknown, isStreaming?: boolean) => void;

export class UpdateThrottle {
  private readonly intervalMs: number;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => TimerHandle;
  private readonly clearTimer: (timer: TimerHandle) => void;
  private readonly states = new WeakMap<object, StreamState>();
  private readonly onDeferredFlush: () => void = () => deferredRenderRequest?.();

  constructor(opts: StreamThrottleOptions = {}) {
    this.intervalMs = opts.intervalMs ?? STREAM_RENDER_INTERVAL_MS;
    this.now = opts.now ?? Date.now;
    this.setTimer =
      opts.setTimer ??
      ((fn, ms) => {
        const timer = setTimeout(fn, ms);
        (timer as unknown as TimerHandle).unref?.();
        return timer as unknown as TimerHandle;
      });
    this.clearTimer = opts.clearTimer ?? ((timer) => clearTimeout(timer as unknown as ReturnType<typeof setTimeout>));
  }

  private stateFor(component: object): StreamState {
    let state = this.states.get(component);
    if (!state) {
      state = { lastFlush: 0, hasFlushed: false, cache: newBlockCache(), subCaches: new Map() };
      this.states.set(component, state);
    }
    return state;
  }

  private wrapChildren(component: object, state: StreamState): void {
    const children = (component as { contentContainer?: { children?: unknown[] } }).contentContainer?.children;
    if (!Array.isArray(children)) return;
    for (let i = 0; i < children.length; i++) {
      const child = children[i];
      if (child instanceof Markdown) {
        children[i] = new StreamingMarkdown(child, state.cache);
      } else if (child instanceof MouseRegion) {
        const inner = (child as unknown as { child?: unknown }).child;
        if (inner instanceof Markdown) {
          let sub = state.subCaches.get(i);
          if (!sub) {
            sub = newBlockCache();
            state.subCaches.set(i, sub);
          }
          (child as unknown as { child: unknown }).child = new StreamingMarkdown(inner, sub);
        }
      }
    }
  }

  private flush(
    component: object,
    original: UpdateContent,
    state: StreamState,
    message: unknown,
    isStreaming: boolean,
  ): void {
    if (state.timer) {
      this.clearTimer(state.timer);
      state.timer = undefined;
    }
    state.pending = undefined;
    original.call(component, message, isStreaming);
    state.lastFlush = this.now();
    state.hasFlushed = true;
    if (isStreaming) this.wrapChildren(component, state);
    else {
      state.cache.lines.clear();
      state.cache.fenceLines.clear();
      state.cache.last = undefined;
      state.subCaches.clear();
    }
  }

  update(component: object, original: UpdateContent, message: unknown, isStreaming: boolean): void {
    const state = this.stateFor(component);
    if (!isStreaming) {
      this.flush(component, original, state, message, false);
      state.hasFlushed = false;
      return;
    }
    const t = this.now();
    if (!state.hasFlushed || t - state.lastFlush >= this.intervalMs) {
      this.flush(component, original, state, message, true);
      return;
    }
    state.pending = { message };
    if (!state.timer) {
      const remaining = Math.max(0, this.intervalMs - (t - state.lastFlush));
      state.timer = this.setTimer(() => {
        state.timer = undefined;
        const pending = state.pending;
        if (pending) {
          this.flush(component, original, state, pending.message, true);
          this.onDeferredFlush();
        }
      }, remaining);
    }
  }
}

/** Installs the streaming throttle + block-cached markdown patch on AssistantMessageComponent. */
export function installStreamingRenderPatch(opts: StreamThrottleOptions = {}): void {
  const proto = AssistantMessageComponent.prototype as unknown as Record<PropertyKey, unknown> & {
    updateContent: UpdateContent;
  };
  if (proto[STREAM_PATCH]) return;
  const throttle = new UpdateThrottle(opts);
  const original = proto.updateContent;
  proto.updateContent = function (this: { isStreaming?: boolean }, message: unknown, isStreaming?: boolean) {
    const streaming = isStreaming === undefined ? Boolean(this.isStreaming) : Boolean(isStreaming);
    throttle.update(this, original, message, streaming);
  } as UpdateContent;
  proto[STREAM_PATCH] = true;
}
