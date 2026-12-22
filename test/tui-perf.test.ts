import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UserMessageComponent } from "@earendil-works/pi-coding-agent";
import { Loader, Spacer, TuiAltScreen, visibleWidth } from "@earendil-works/pi-tui";
import { chatCacheKey, sameKey } from "../src/chat-cache";
import { installBottomPin } from "../src/footer-align";
import { installRetryErrorCollapse } from "../src/retry-failed-line";
import { installThinkingFold } from "../src/thinking-fold";
import { registerToolView } from "../src/tool-view";
import { installTuiPerfGuards, isStatusOnlyRenderActive, WORKING_SPINNER_INTERVAL_MS } from "../src/tui-perf";
import { installTestTheme } from "./test-theme";

installTestTheme();

function fakeTerminal() {
  return {
    columns: 80,
    rows: 24,
    start() {},
    stop() {},
    write() {},
    hideCursor() {},
    showCursor() {},
    clearProgressIntervalCalls: 0,
    clearProgressInterval() {
      this.clearProgressIntervalCalls++;
      return true;
    },
  };
}

describe("TUI idle CPU and spinner dirty-rect isolation (#1932, #2283)", () => {
  test("StatusIndicator spinner ticks reuse cached chatContainer lines without walking or rendering children", async () => {
    const term = fakeTerminal();
    const renderer = new TuiAltScreen(term as never, false);
    const ui = {
      requestRender: (force?: boolean) => renderer.requestRender(force),
      terminal: term,
    };

    let childRenders = 0;
    const chatContainer = {
      children: [
        new UserMessageComponent("hello"),
        {
          render: () => {
            childRenders++;
            return ["uncached child row"];
          },
        },
      ] as unknown[],
      invalidate() {},
      addChild(c: unknown) {
        this.children.push(c);
      },
      removeChild(c: unknown) {
        const i = this.children.indexOf(c);
        if (i >= 0) this.children.splice(i, 1);
      },
      clear() {
        this.children = [];
      },
      render: (_w: number) => [] as string[],
    };

    let watcherCleared = 0;
    let branchRefreshed = 0;
    let statusCleared = 0;
    const mode = {
      renderer,
      ui,
      chatContainer,
      session: { isStreaming: false, isCompacting: false },
      activeStatusIndicator: { kind: "working" },
      clearStatusIndicator: (kind?: string) => {
        if (kind === "working") {
          statusCleared++;
          mode.activeStatusIndicator = undefined as never;
        }
      },
      footerDataProvider: {
        clearGitWatchers: () => {
          watcherCleared++;
        },
        setupGitWatcher: () => {
          throw new Error("should not run after installTuiPerfGuards");
        },
        refreshGitBranchAsync: async () => {
          branchRefreshed++;
        },
      },
      handleEvent: async (_event: { type?: string }) => {},
    };

    const collapse = installRetryErrorCollapse(mode, (c) => c instanceof Spacer, visibleWidth, {
      key: chatCacheKey,
      same: sameKey,
    });
    installTuiPerfGuards(mode, collapse);

    expect(watcherCleared).toBe(1);
    expect(() => mode.footerDataProvider.setupGitWatcher()).not.toThrow();

    // First draw renders the transcript.
    const first = chatContainer.render(80);
    expect(childRenders).toBe(1);

    // StatusIndicator extends Loader and implements renderInBorder().
    class FakeStatusIndicator extends Loader {
      renderInBorder() {
        return "⠋ Working · 1s";
      }
    }
    const statusLoader = new FakeStatusIndicator(
      ui as never,
      (s) => s,
      (s) => s,
      "Working",
    );
    try {
      // Simulate 25 spinner frames + working message updates: chatContainer must stay clean (O(1) reuse).
      for (let i = 0; i < 25; i++) {
        statusLoader.setMessage(`Working · ${i}s`);
        expect(isStatusOnlyRenderActive()).toBe(false);
        const again = chatContainer.render(80);
        expect(again).toBe(first);
      }
      expect(childRenders).toBe(1);

      // A plain Loader (e.g. BashExecutionComponent's !cmd spinner inside chatContainer) DOES mark dirty.
      const bashLoader = new Loader(
        ui as never,
        (s) => s,
        (s) => s,
        "Running...",
      );
      try {
        bashLoader.setMessage("Running... 1s");
        chatContainer.render(80);
        expect(childRenders).toBe(2);
      } finally {
        bashLoader.stop();
      }

      // A streaming text update (regular ui.requestRender) marks dirty and re-renders.
      ui.requestRender();
      chatContainer.render(80);
      expect(childRenders).toBe(3);

      // Width change invalidates clean snapshot.
      chatContainer.render(100);
      expect(childRenders).toBe(4);
    } finally {
      statusLoader.stop();
    }

    // turn_end refreshes git branch; agent_settled cleans up any orphaned working indicator & progress timer.
    await mode.handleEvent({ type: "turn_end" });
    expect(branchRefreshed).toBe(1);
    await mode.handleEvent({ type: "agent_settled" });
    expect(statusCleared).toBe(1);
    expect(term.clearProgressIntervalCalls).toBe(1);
  });

  test("Loader.restartAnimation unrefs its interval so idle/exiting processes are not held open", () => {
    installTuiPerfGuards({}, undefined);
    let unrefCalled = false;
    const origSetInterval = globalThis.setInterval;
    globalThis.setInterval = ((..._args: unknown[]) => ({
      unref() {
        unrefCalled = true;
      },
    })) as unknown as typeof setInterval;
    const origClearInterval = globalThis.clearInterval;
    globalThis.clearInterval = (() => {}) as unknown as typeof clearInterval;
    try {
      const loader = new Loader(
        { requestRender() {} } as never,
        (s) => s,
        (s) => s,
        "Working",
      );
      loader.stop();
      expect(unrefCalled).toBe(true);
    } finally {
      globalThis.setInterval = origSetInterval;
      globalThis.clearInterval = origClearInterval;
    }
  });

  test("R7: working spinner defaults to 240 ms even after SDK resets the indicator", () => {
    const calls: Array<{ intervalMs?: number } | undefined> = [];
    const mode = {
      setWorkingIndicator: (options?: { intervalMs?: number }) => {
        calls.push(options);
      },
    };
    installTuiPerfGuards(mode as never);
    expect(WORKING_SPINNER_INTERVAL_MS).toBe(240);
    expect(calls.at(-1)).toEqual({ intervalMs: 240 });
    mode.setWorkingIndicator();
    expect(calls.at(-1)).toEqual({ intervalMs: 240 });
    mode.setWorkingIndicator({ intervalMs: 100 });
    expect(calls.at(-1)).toEqual({ intervalMs: 100 });
  });

  test("installBottomPin stashes dock containers so short transcripts render them once per frame", async () => {
    let editorRenders = 0;
    let footerRenders = 0;
    const headerContainer = { render: (_w: number) => ["h"] };
    const chatContainer = { render: (_w: number) => ["msg"] };
    const editorContainer = { render: (_w: number) => (editorRenders++, ["e1", "e2", "e3"]) };
    const footerContainer = { render: (_w: number) => (footerRenders++, ["f1"]) };
    const empty = { render: (_w: number) => [] as string[] };
    Object.defineProperty(process.stdout, "rows", { value: 40, configurable: true });
    const mode = {
      headerContainer,
      documentContainer: { children: [headerContainer, chatContainer] },
      pendingMessagesContainer: empty,
      statusContainer: empty,
      widgetContainerAbove: empty,
      editorContainer,
      widgetContainerBelow: empty,
      footerContainer,
    };
    installBottomPin(mode);
    headerContainer.render(80);
    editorContainer.render(80);
    footerContainer.render(80);
    expect(editorRenders).toBe(1);
    expect(footerRenders).toBe(1);
    await Promise.resolve();
    editorContainer.render(80);
    expect(editorRenders).toBe(2);
  });

  test("chatCacheKey caches Spacer and UserMessageComponent even while a turn is open", () => {
    const fold = installThinkingFold({ mode: () => "compact", pinned: () => false });
    fold.startTurn();
    try {
      expect(chatCacheKey(new Spacer(1))).toBeDefined();
      expect(chatCacheKey(new UserMessageComponent("prompt"))).toBeDefined();
    } finally {
      fold.endTurn();
    }
  });

  test("tool-view pushPhase deduplicates unchanged working messages and stops on agent_settled", () => {
    const handlers = new Map<string, (e: unknown, c: unknown) => void>();
    const pi = {
      registerToolRenderer() {},
      registerCommand() {},
      on: (name: string, h: (e: unknown, c: unknown) => void) => handlers.set(name, h),
    };
    registerToolView(pi as never, join(mkdtempSync(join(tmpdir(), "tv-")), "mode"));
    const messages: Array<string | undefined> = [];
    const ctx = {
      ui: {
        setWidget() {},
        setWorkingMessage: (m?: string) => messages.push(m),
      },
    };
    handlers.get("agent_start")!({}, ctx);
    handlers.get("before_provider_request")!({}, ctx);
    handlers.get("before_provider_request")!({}, ctx);
    // Identical phase within the same second should only emit once.
    expect(messages.filter((m) => m?.startsWith("Waiting for model"))).toHaveLength(1);
    handlers.get("agent_settled")!({}, ctx);
    const countAfterSettled = messages.length;
    handlers.get("before_provider_request")!({}, ctx);
    expect(messages.length).toBe(countAfterSettled);
  });
});

describe("phase 2 streaming event coalescing", () => {
  test("coalesces message_update events and flushes the pending one before any other event", async () => {
    const seen: string[] = [];
    const mode = {
      ui: { requestRender: () => {} },
      handleEvent: async (event: { type?: string; seq?: number }) => {
        seen.push(`${event.type}:${event.seq ?? ""}`);
      },
    };
    installTuiPerfGuards(mode, undefined);
    await mode.handleEvent({ type: "message_update", seq: 1 });
    expect(seen).toEqual(["message_update:1"]);
    mode.handleEvent({ type: "message_update", seq: 2 });
    mode.handleEvent({ type: "message_update", seq: 3 });
    expect(seen).toEqual(["message_update:1"]);
    await mode.handleEvent({ type: "message_end", seq: 4 });
    expect(seen).toEqual(["message_update:1", "message_update:3", "message_end:4"]);
  });

  test("flushes the last delta within 80 ms after a pause and bounds frames for 100 deltas", async () => {
    const delivered: number[] = [];
    let renders = 0;
    const mode = {
      ui: {
        requestRender: () => {
          renders++;
        },
      },
      handleEvent: async (event: { type?: string; seq?: number }) => {
        if (event.type === "message_update") {
          delivered.push(event.seq!);
          mode.ui.requestRender();
        }
      },
    };
    installTuiPerfGuards(mode, undefined);
    const started = performance.now();
    for (let i = 0; i < 100; i++) mode.handleEvent({ type: "message_update", seq: i });
    expect(delivered).toEqual([0]);
    expect(renders).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(delivered).toEqual([0, 99]);
    expect(renders).toBe(2);
    expect(performance.now() - started).toBeLessThan(400);
  });

  test("streaming requests mark the transcript tail-only; other events stay full", async () => {
    const dirty: Array<boolean | undefined> = [];
    const term = fakeTerminal();
    const renderer = new TuiAltScreen(term as never, false);
    const chat = {
      children: [] as unknown[],
      invalidate() {},
      addChild(child: unknown) {
        this.children.push(child);
      },
      removeChild(child: unknown) {
        const index = this.children.indexOf(child);
        if (index >= 0) this.children.splice(index, 1);
      },
      clear() {
        this.children = [];
      },
      render: () => [] as string[],
    };
    const mode = {
      renderer,
      ui: { requestRender: (force?: boolean) => renderer.requestRender(force) },
      chatContainer: chat,
      handleEvent: async (_event: { type?: string }) => {
        mode.ui.requestRender();
      },
    };
    const collapse = installRetryErrorCollapse(mode as never, () => false, visibleWidth, {
      key: chatCacheKey,
      same: sameKey,
    })!;
    const originalMarkDirty = collapse.markDirty;
    collapse.markDirty = (tailOnly?: boolean) => {
      dirty.push(tailOnly);
      originalMarkDirty(tailOnly);
    };
    installTuiPerfGuards(mode as never, collapse);
    await mode.handleEvent({ type: "message_update" });
    expect(dirty.at(-1)).toBe(true);
    await mode.handleEvent({ type: "message_end" });
    expect(dirty.at(-1)).toBe(false);
  });
});
