// Dismissible overlay for /btw answers. The pure renderer is safe to test at any
// terminal size; createBtwOverlayComponent wires it to ctx.ui.custom and handles
// keys: Space/Enter/Esc close, arrows/PageUp/PageDown/Home/End scroll, Left/Right
// page through earlier side answers.
import type { Theme } from "@earendil-works/pi-coding-agent";
import { getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import {
  decodeKittyPrintable,
  Markdown,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";

export interface BtwViewEntry {
  question: string;
  answer: string;
  error?: string;
  done: boolean;
}

export type BtwExchange = BtwViewEntry;

export interface BtwOverlayView {
  entries: readonly BtwViewEntry[];
  index: number;
  scroll: number;
  /** Keep the viewport pinned to the end while the answer streams. */
  followEnd: boolean;
}

export interface BtwOverlayStyle {
  accent(s: string): string;
  border(s: string): string;
  dim(s: string): string;
  error(s: string): string;
  text(s: string): string;
  bold(s: string): string;
}

export interface BtwOverlayRenderResult {
  lines: string[];
  maxScroll: number;
  viewport: number;
  scroll: number;
}

export const BTW_FOOTER_PARTS = ["Space/Enter/Esc close", "↑↓/j/k scroll", "PgUp/PgDn page", "Home/End"];

export type BtwAnswerRenderer = (answer: string, width: number, key?: object) => string[];

export function renderBtwOverlay(
  view: BtwOverlayView,
  width: number,
  rows: number,
  st: BtwOverlayStyle,
  renderAnswer: BtwAnswerRenderer,
): BtwOverlayRenderResult {
  const boxWidth = Math.max(1, Math.floor(width));
  const inner = Math.max(1, boxWidth - 2);
  const contentWidth = Math.max(1, inner - 2);
  const entry = view.entries[Math.min(Math.max(0, view.index), view.entries.length - 1)];
  if (!entry) return { lines: [], maxScroll: 0, viewport: 1, scroll: 0 };

  const questionBudget = Math.max(1, contentWidth * 2 + 1);
  const questionTruncated = entry.question.length > questionBudget;
  const question = questionTruncated ? entry.question.slice(0, questionBudget) : entry.question;
  const headAll = wrapTextWithAnsi(`${st.accent(st.bold("/btw"))} ${st.text(question)}`, contentWidth);
  const head = headAll.slice(0, 2);
  if (head.length > 0 && (questionTruncated || headAll.length > 2)) {
    const last = head.length - 1;
    head[last] = `${truncateToWidth(head[last] ?? "", Math.max(1, contentWidth - 1))}…`;
  }

  let body: string[];
  if (entry.error) {
    body = wrapTextWithAnsi(st.error(entry.error), contentWidth);
  } else if (entry.answer.trim()) {
    body = renderAnswer(entry.answer, contentWidth, entry);
    if (!entry.done) body = [...body, st.dim("…")];
  } else if (entry.done) {
    body = [st.dim("(no answer)")];
  } else {
    body = [st.dim("Thinking…")];
  }
  if (body.length === 0) body = [st.dim("(no answer)")];

  const maxBoxLines = Math.min(
    Math.max(6, Math.floor(rows)),
    Math.max(8, Math.min(28, Math.floor(Math.max(8, rows) * 0.7))),
  );
  const hintReserve = Math.max(1, Math.min(2, maxBoxLines - 2 - head.length - 2));
  const viewport = Math.max(1, maxBoxLines - 2 - head.length - hintReserve);
  const maxScroll = Math.max(0, body.length - viewport);
  const scroll = view.followEnd ? maxScroll : Math.min(Math.max(0, view.scroll), maxScroll);
  const visible = body.slice(scroll, scroll + viewport);
  while (visible.length < viewport) visible.push("");

  const parts = [...BTW_FOOTER_PARTS];
  if (view.entries.length > 1) parts.push("←→ history");
  const historyIndex = view.entries.length > 1 ? ` · ${view.index + 1}/${view.entries.length}` : "";
  const range =
    body.length > viewport ? ` · lines ${scroll + 1}-${Math.min(body.length, scroll + viewport)}/${body.length}` : "";
  const hint = wrapTextWithAnsi(st.dim(`${parts.join(" · ")}${historyIndex}${range}`), contentWidth).slice(
    0,
    hintReserve,
  );

  const padRow = (content: string) => {
    const fitted = visibleWidth(content) > contentWidth ? truncateToWidth(content, contentWidth) : content;
    const padded = fitted + " ".repeat(Math.max(0, contentWidth - visibleWidth(fitted)));
    return `${st.border("│")} ${padded} ${st.border("│")}`;
  };
  const rule = (left: string, right: string) => st.border(`${left}${"─".repeat(inner)}${right}`);
  const lines = [rule("╭", "╮"), ...head.map(padRow), ...visible.map(padRow), ...hint.map(padRow), rule("╰", "╯")].map(
    (line) => (visibleWidth(line) > boxWidth ? truncateToWidth(line, boxWidth) : line),
  );

  return { lines, maxScroll, viewport, scroll };
}

interface MarkdownCacheSlot {
  md: Markdown;
  text: string;
  width: number;
  lines: string[];
}

function createMarkdownCacheSlot(): MarkdownCacheSlot {
  return { md: new Markdown("", 0, 0, getMarkdownTheme()), text: "", width: -1, lines: [] };
}

function createMarkdownAnswerRenderer(): BtwAnswerRenderer {
  const slots = new WeakMap<object, MarkdownCacheSlot>();
  let fallback: MarkdownCacheSlot | undefined;
  return (answer, width, key) => {
    let slot: MarkdownCacheSlot;
    if (key) {
      slot = slots.get(key) ?? createMarkdownCacheSlot();
      slots.set(key, slot);
    } else {
      slot = fallback ?? (fallback = createMarkdownCacheSlot());
    }
    if (slot.text !== answer) {
      slot.md.setText(answer);
      slot.text = answer;
      slot.width = -1;
    }
    if (slot.width !== width) {
      slot.lines = slot.md.render(width);
      slot.width = width;
    }
    return slot.lines;
  };
}

export interface BtwOverlayComponent {
  render(width: number): string[];
  invalidate(): void;
  dispose(): void;
  handleInput(data: string): void;
  /** Ask the TUI to draw updated entry content. */
  refresh(): void;
  /** Currently displayed history entry. */
  currentIndex(): number;
}

export interface BtwOverlayComponentOptions {
  entries: readonly BtwViewEntry[];
  index: number;
  theme: Theme;
  tui: { requestRender(): void; terminal?: { rows?: number } };
  done: () => void;
  /** Called when pi disposes the overlay (normal close also ends here, so keep it idempotent). */
  onDispose?: () => void;
}

export function createBtwOverlayComponent(opts: BtwOverlayComponentOptions): BtwOverlayComponent {
  const count = opts.entries.length;
  let index = Math.min(Math.max(0, opts.index), Math.max(0, count - 1));
  let scroll = 0;
  let followEnd = !opts.entries[index]?.done;
  let lastMaxScroll = 0;
  let lastViewport = 1;
  let finished = false;
  const scrollByIndex = new Map<number, { scroll: number; followEnd: boolean }>();

  const style: BtwOverlayStyle = {
    accent: (s) => opts.theme.fg("accent", s),
    border: (s) => opts.theme.fg("border", s),
    dim: (s) => opts.theme.fg("dim", s),
    error: (s) => opts.theme.fg("error", s),
    text: (s) => opts.theme.fg("text", s),
    bold: (s) => opts.theme.bold(s),
  };
  const renderAnswer = createMarkdownAnswerRenderer();

  const finish = () => {
    if (finished) return;
    finished = true;
    opts.done();
  };
  const scrollTo = (next: number) => {
    scroll = Math.min(lastMaxScroll, Math.max(0, next));
    followEnd = scroll >= lastMaxScroll;
    opts.tui.requestRender();
  };

  return {
    render(width: number) {
      const result = renderBtwOverlay(
        { entries: opts.entries, index, scroll, followEnd },
        width,
        opts.tui.terminal?.rows ?? 40,
        style,
        renderAnswer,
      );
      lastMaxScroll = result.maxScroll;
      lastViewport = result.viewport;
      scroll = result.scroll;
      return result.lines;
    },
    invalidate() {},
    dispose() {
      finished = true;
      opts.onDispose?.();
    },
    refresh() {
      if (!finished) opts.tui.requestRender();
    },
    currentIndex: () => index,
    handleInput(data: string) {
      if (finished) return;
      const printable = decodeKittyPrintable(data);
      const ch = printable ?? data;
      if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c") || data === "\x1b" || data === "\x03") {
        finish();
        return;
      }
      if (
        matchesKey(data, "enter") ||
        matchesKey(data, "return") ||
        matchesKey(data, "space") ||
        data === "\r" ||
        data === "\n" ||
        ch === " "
      ) {
        finish();
        return;
      }
      if (matchesKey(data, "up") || ch === "k") {
        scrollTo(scroll - 1);
      } else if (matchesKey(data, "down") || ch === "j") {
        scrollTo(scroll + 1);
      } else if (matchesKey(data, "pageUp")) {
        scrollTo(scroll - lastViewport);
      } else if (matchesKey(data, "pageDown")) {
        scrollTo(scroll + lastViewport);
      } else if (matchesKey(data, "home")) {
        scrollTo(0);
      } else if (matchesKey(data, "end")) {
        scrollTo(lastMaxScroll);
      } else if (matchesKey(data, "left") || matchesKey(data, "right")) {
        if (count > 1) {
          const delta = matchesKey(data, "left") ? -1 : 1;
          const next = Math.min(count - 1, Math.max(0, index + delta));
          if (next !== index) {
            scrollByIndex.set(index, { scroll, followEnd });
            index = next;
            const saved = scrollByIndex.get(index);
            scroll = saved?.scroll ?? 0;
            followEnd = saved?.followEnd ?? !opts.entries[index]?.done;
            opts.tui.requestRender();
          }
        }
      }
    },
  };
}
