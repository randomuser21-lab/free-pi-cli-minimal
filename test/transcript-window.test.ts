import { describe, expect, test } from "bun:test";
import { Container, stripTerminalSequences, Text, visibleWidth } from "@earendil-works/pi-tui";
import { chatCacheKey, sameKey } from "../src/chat-cache";
import { installRetryErrorCollapse } from "../src/retry-failed-line";

const plain = (line: string) => stripTerminalSequences(line).trim();

function setup(children: Text[], opts: { followEnd?: boolean; scrollTop?: number; viewport?: number } = {}) {
  const chat = new Container();
  for (const child of children) chat.addChild(child as never);
  const scrollView = {
    currentViewportHeight: opts.viewport ?? 10,
    currentScrollTop: opts.scrollTop ?? 0,
    followingEnd: opts.followEnd ?? true,
  };
  const mode: {
    chatContainer: Container;
    transcriptScrollView: typeof scrollView;
    ui: { terminal: { rows: number } };
    renderer?: {
      mode?: string;
      activeSearch?: unknown;
      selectionAnchor?: unknown;
      selectionFocus?: unknown;
      hasActiveSelection?: () => boolean;
    };
  } = {
    chatContainer: chat,
    transcriptScrollView: scrollView,
    ui: { terminal: { rows: opts.viewport ?? 10 } },
  };
  const handle = installRetryErrorCollapse(
    mode,
    () => false,
    visibleWidth,
    { key: chatCacheKey, same: sameKey },
    { window: true, margin: 4, headerSlack: 0 },
  )!;
  handle.enableCleanTracking();
  return { chat, scrollView, mode, handle };
}

const makeRows = (count: number) =>
  Array.from(
    { length: count },
    (_, i) => new Text(Array.from({ length: 5 }, (_, j) => `row-${i}-${j}`).join("\n"), 0, 0),
  );

const cached = (t: Text) => (t as unknown as { cachedLines?: string[] }).cachedLines;

describe("windowed transcript rendering", () => {
  test("keeps only viewport rows rendered, releases offscreen caches, and keeps exact total height", () => {
    const rows = makeRows(200);
    const { chat, handle } = setup(rows);
    const lines = chat.render(80);
    expect(lines.length).toBe(1000);
    // Bottom is following end: the last rows are rendered, the top is placeholders.
    expect(plain(lines[999]!)).toContain("row-199-4");
    expect(lines[0]).toBe("");
    expect(cached(rows[0]!)).toBeUndefined();
    expect(cached(rows[199]!)).toBeDefined();
    expect(chat.render(80)).toBe(lines); // clean fast path returns the same cached snapshot

    // Scroll to the top in the next test (needs the fake scroll view handle).
    handle.markDirty();
  });

  test("scroll updates the window, clears old caches, and search/selection falls back to full lines", () => {
    const rows = makeRows(200);
    const { chat, scrollView, mode, handle } = setup(rows);
    const baseline = chat.render(80);
    // baseline from the window itself is enough for the visible rows; build an unwindowed reference via a second chat.
    const refRows = makeRows(200);
    const refChat = new Container();
    for (const row of refRows) refChat.addChild(row as never);
    const refMode = { chatContainer: refChat };
    installRetryErrorCollapse(refMode, () => false, visibleWidth, { key: chatCacheKey, same: sameKey });
    const reference = refChat.render(80);
    expect(baseline.length).toBe(reference.length);

    // Top of the transcript: first rows materialized, old bottom caches released.
    scrollView.followingEnd = false;
    scrollView.currentScrollTop = 0;
    handle.markDirty();
    const top = chat.render(80);
    expect(plain(top[0]!)).toBe(plain(reference[0]!));
    expect(plain(top[4]!)).toBe(plain(reference[4]!));
    expect(cached(rows[0]!)).toBeDefined();
    expect(cached(rows[199]!)).toBeUndefined();
    expect(top[500]).toBe("");

    // Middle scroll without markDirty: the viewport key alone forces a fresh window.
    scrollView.currentScrollTop = 400;
    const middle = chat.render(80);
    expect(plain(middle[400]!)).toBe(plain(reference[400]!));
    expect(plain(middle[409]!)).toBe(plain(reference[409]!));
    expect(cached(rows[80]!)).toBeDefined();
    expect(cached(rows[0]!)).toBeUndefined();
    expect(cached(rows[199]!)).toBeUndefined();

    // Opening search needs the complete transcript: windowing is disabled while it is active.
    mode.renderer = { activeSearch: {} };
    const full = chat.render(80);
    expect(plain(full[0]!)).toBe(plain(reference[0]!));
    expect(plain(full[999]!)).toBe(plain(reference[999]!));
    expect(cached(rows[0]!)).toBeDefined();
    expect(cached(rows[199]!)).toBeDefined();

    // Closing search re-enables windowing and evicts rows far from the viewport again.
    mode.renderer = {};
    const after = chat.render(80);
    expect(plain(after[400]!)).toBe(plain(reference[400]!));
    expect(cached(rows[0]!)).toBeUndefined();
    expect(cached(rows[199]!)).toBeUndefined();

    // Regular (non-fullscreen) mode has no viewport window: it must always render all rows.
    mode.renderer = { mode: "regular" };
    scrollView.followingEnd = true;
    const regular = chat.render(80);
    expect(plain(regular[0]!)).toBe(plain(reference[0]!));
    expect(plain(regular[999]!)).toBe(plain(reference[999]!));
    expect(cached(rows[0]!)).toBeDefined();
    expect(cached(rows[199]!)).toBeDefined();
  });

  test("a visible uncached row whose height changed keeps lines and layout aligned", () => {
    const dynamic = {
      n: 1,
      render() {
        return Array.from({ length: this.n }, (_, i) => `dyn-${i}`);
      },
    };
    const rows = Array.from({ length: 50 }, (_, i) => new Text(`row-${i}`, 0, 0));
    const chat = new Container();
    chat.addChild(dynamic as never);
    for (const row of rows) chat.addChild(row as never);
    const scrollView = { currentViewportHeight: 5, currentScrollTop: 0, followingEnd: true };
    const mode = {
      chatContainer: chat,
      transcriptScrollView: scrollView,
      ui: { terminal: { rows: 5 } },
    };
    installRetryErrorCollapse(
      mode as never,
      () => false,
      visibleWidth,
      { key: chatCacheKey, same: sameKey },
      { window: true, margin: 0, headerSlack: 0 },
    );
    expect(chat.render(20).length).toBe(51);

    scrollView.followingEnd = false;
    scrollView.currentScrollTop = 0;
    dynamic.n = 2;
    const second = chat.render(20);
    expect(second.slice(0, 3).map(plain)).toEqual(["dyn-0", "dyn-1", "row-0"]);
    const layout = (chat as unknown as { mouseLayout?: { children: Array<{ height: number }> } }).mouseLayout!;
    expect(layout.children[0]!.height).toBe(2);
  });

  test("evicting an offscreen renderer drops its internal cache too", () => {
    const custom = {
      cache: {
        rawContent: "x".repeat(1000),
        newlines: 1,
        hasNonNewline: true,
        normalizedLines: ["x"],
        highlightedLines: ["x"],
        highlighted: ["x"],
        highlightKey: "k",
      },
      render: () => ["custom"],
    };
    const rows = makeRows(200);
    const chat = new Container();
    chat.addChild(custom as never);
    for (const row of rows) chat.addChild(row as never);
    const mode = {
      chatContainer: chat,
      transcriptScrollView: { currentViewportHeight: 10, currentScrollTop: 0, followingEnd: true },
      ui: { terminal: { rows: 10 } },
    };
    installRetryErrorCollapse(
      mode as never,
      () => false,
      visibleWidth,
      { key: chatCacheKey, same: sameKey },
      { window: true, margin: 4, headerSlack: 0 },
    );
    chat.render(80);
    expect(custom.cache.rawContent).toBe("");
    expect(custom.cache.newlines).toBe(0);
    expect(custom.cache.hasNonNewline).toBe(false);
    expect(custom.cache.normalizedLines).toEqual([]);
    expect(custom.cache.highlightedLines).toEqual([]);
    expect(custom.cache.highlighted).toBeUndefined();
    expect(custom.cache.highlightKey).toBeUndefined();
  });
});

describe("phase 2 viewport and click fixes", () => {
  test("a single click (anchor equals focus) keeps the window; a real range renders the full transcript", () => {
    const rows = makeRows(200);
    const { chat, mode, handle } = setup(rows);
    const baseline = chat.render(80);
    expect(baseline[0]).toBe("");
    const point = { row: 0, col: 1 };
    mode.renderer = { selectionAnchor: point, selectionFocus: point };
    handle.markDirty();
    const clicked = chat.render(80);
    expect(clicked[0]).toBe("");
    expect(clicked.length).toBe(baseline.length);
    mode.renderer = { selectionAnchor: point, selectionFocus: { ...point, col: 5 } };
    handle.markDirty();
    const dragged = chat.render(80);
    expect(plain(dragged[0]!)).toContain("row-0-0");
    mode.renderer = {
      selectionAnchor: point,
      selectionFocus: { ...point, col: 5 },
      hasActiveSelection: () => false,
    };
    handle.markDirty();
    const methodClick = chat.render(80);
    expect(methodClick[0]).toBe("");
  });

  test("tail-only dirty renders match a full render through streaming and appended rows", () => {
    const rows = Array.from({ length: 80 }, (_, i) => new Text(`row-${i}`, 0, 0));
    const { chat, handle } = setup(rows, { viewport: 10 });
    const fullRender = () => {
      const refChat = new Container();
      for (const child of chat.children) {
        const text = (child as unknown as { text?: string }).text;
        refChat.addChild((text !== undefined ? new Text(text, 0, 0) : child) as never);
      }
      const refMode = { chatContainer: refChat };
      installRetryErrorCollapse(refMode, () => false, visibleWidth, { key: chatCacheKey, same: sameKey });
      const lines = refChat.render(80);
      const layout = (refChat as unknown as { mouseLayout: { children: Array<{ height: number }> } }).mouseLayout;
      return { lines, heights: layout.children.map((c) => c.height) };
    };
    const check = () => {
      const out = chat.render(80);
      const full = fullRender();
      expect(out.length).toBe(full.lines.length);
      expect(out.slice(-10).map(plain)).toEqual(full.lines.slice(-10).map(plain));
      const layout = (chat as unknown as { mouseLayout: { children: Array<{ height: number }> } }).mouseLayout;
      expect(layout.children.map((c) => c.height)).toEqual(full.heights);
    };
    check();
    (rows.at(-1) as Text).setText("stream-0");
    handle.markDirty(true);
    check();
    const appended = new Text("appended", 0, 0);
    chat.addChild(appended as never);
    handle.markDirty(true);
    check();
    appended.setText("appended stream-1");
    handle.markDirty(true);
    check();
  });
});
