import { describe, expect, test } from "bun:test";
import type { AssistantMessage, AssistantMessageEvent, Message } from "@earendil-works/pi-ai";
import { visibleWidth } from "@earendil-works/pi-tui";
import {
  BTW_INSTRUCTIONS,
  BTW_PENDING_TOOL_RESULT,
  BTW_USAGE_HINT,
  btwErrorText,
  btwQuestionText,
  buildBtwContext,
  closePendingToolCalls,
  createBtwState,
  formatBtwExchange,
  handleBtwCommand,
  rememberBtw,
  streamBtwAnswer,
} from "../src/btw";
import {
  type BtwOverlayStyle,
  type BtwViewEntry,
  createBtwOverlayComponent,
  renderBtwOverlay,
} from "../src/btw-overlay";
import { CONNECTION_NOTICE } from "../src/error-notice";

const model = { provider: "free-pi", id: "deepseek-v4-flash" } as never;

function systemMessage(text: string): Message {
  return {
    role: "system",
    content: text,
    sections: { tools: "TOOL SECTION" },
    toolsAdded: [{ name: "read", description: "read", parameters: {} as never }],
    timestamp: 1,
  };
}

function fakeSessionContext(messages: Message[], sessionId = "sess-1") {
  return {
    getSystemPrompt: () => "FALLBACK PROMPT",
    sessionManager: {
      buildSessionProjection: () => ({ messages }),
      getSessionId: () => sessionId,
    },
  };
}

describe("/btw context", () => {
  test("keeps the conversation, drops tool declarations, and appends the side question", () => {
    const assistant: Message = {
      role: "assistant",
      content: [
        { type: "text", text: "Reading the file." },
        { type: "toolCall", id: "call-1", name: "read", arguments: { path: "a.ts" } },
      ],
      api: "openai-completions",
      provider: "free-pi",
      model: "deepseek-v4-flash",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "toolUse",
      timestamp: 3,
    };
    const ctx = fakeSessionContext([
      systemMessage("BASE PROMPT"),
      { role: "user", content: "Please read a.ts", timestamp: 2 },
      assistant,
    ]);

    const context = buildBtwContext(ctx as never, "  what file? ", 123);
    expect(context.systemPrompt).toContain("BASE PROMPT");
    expect(context.systemPrompt).toContain("TOOL SECTION");
    expect(context.systemPrompt).not.toContain("read");
    expect(context.tools).toBeUndefined();

    const roles = context.messages.map((m) => m.role);
    expect(roles).toEqual(["user", "assistant", "toolResult", "user"]);
    const pending = context.messages[2] as { content: Array<{ text: string }> };
    expect(pending.content[0]?.text).toBe(BTW_PENDING_TOOL_RESULT);
    const side = context.messages[3] as { content: string | Array<{ text: string }>; timestamp: number };
    expect(side.timestamp).toBe(123);
    const sideText = typeof side.content === "string" ? side.content : side.content.map((b) => b.text).join("");
    expect(sideText).toContain(BTW_INSTRUCTIONS);
    expect(sideText).toContain("<btw>");
    expect(sideText).toContain("Question: what file?");
  });

  test("does not duplicate a tool result that is already present", () => {
    const messages: Message[] = [
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "c1", name: "read", arguments: {} }],
        api: "openai-completions",
        provider: "free-pi",
        model: "m",
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "toolUse",
        timestamp: 1,
      },
      {
        role: "toolResult",
        toolCallId: "c1",
        toolName: "read",
        content: [{ type: "text", text: "file content" }],
        isError: false,
        timestamp: 2,
      },
    ];
    const closed = closePendingToolCalls(messages, 9);
    expect(closed).toHaveLength(2);
    expect(closed).not.toContainEqual(
      expect.objectContaining({ content: [{ type: "text", text: BTW_PENDING_TOOL_RESULT }] }),
    );
  });

  test("inserts a placeholder result before a later message, not at the end", () => {
    const messages: Message[] = [
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "c1", name: "read", arguments: {} }],
        api: "openai-completions",
        provider: "free-pi",
        model: "m",
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "toolUse",
        timestamp: 1,
      },
      { role: "user", content: "next", timestamp: 2 },
    ];
    const closed = closePendingToolCalls(messages, 9);
    expect(closed.map((m) => m.role)).toEqual(["assistant", "toolResult", "user"]);
    expect((closed[1] as { toolCallId: string }).toolCallId).toBe("c1");
  });

  test("falls back to ctx.getSystemPrompt() when the transcript has no system message", () => {
    const ctx = fakeSessionContext([{ role: "user", content: "hi", timestamp: 1 }]);
    expect(buildBtwContext(ctx as never, "q", 5).systemPrompt).toBe("FALLBACK PROMPT");
  });

  test("btwQuestionText trims the question", () => {
    expect(btwQuestionText("  hi  ")).toContain("Question: hi\n</btw>");
  });
});

function fakeStream(events: AssistantMessageEvent[], final: AssistantMessage) {
  return {
    async *[Symbol.asyncIterator]() {
      for (const event of events) yield event;
    },
    result: async () => final,
  };
}

function finalMessage(
  text: string,
  stopReason: AssistantMessage["stopReason"] = "stop",
  errorMessage?: string,
): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "openai-completions",
    provider: "free-pi",
    model: "deepseek-v4-flash",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    errorMessage,
    timestamp: 1,
  };
}

describe("streamBtwAnswer", () => {
  test("streams text with no tools and marks the request as a non-ad side request", async () => {
    let seen: { model: unknown; context: unknown; options: Record<string, unknown> } | undefined;
    const final = finalMessage("Hello");
    const ctx = {
      model,
      ...fakeSessionContext([systemMessage("PROMPT"), { role: "user", content: "hi", timestamp: 1 }]),
      modelRegistry: {
        streamSimple: (m: unknown, context: unknown, options: Record<string, unknown>) => {
          seen = { model: m, context, options };
          return fakeStream(
            [
              { type: "start", partial: final },
              { type: "text_delta", contentIndex: 0, delta: "Hel", partial: final },
              { type: "text_delta", contentIndex: 0, delta: "lo", partial: final },
              { type: "done", reason: "stop", message: final },
            ],
            final,
          );
        },
      },
    };
    const updates: string[] = [];
    const controller = new AbortController();
    const result = await streamBtwAnswer({
      ctx: ctx as never,
      question: "what?",
      signal: controller.signal,
      onUpdate: (text) => updates.push(text),
    });
    expect(result).toEqual({ text: "Hello" });
    expect(updates).toEqual(["Hel", "Hello"]);
    expect(seen).toBeDefined();
    if (!seen) return;
    expect(seen.model).toBe(model);
    expect((seen.context as { tools?: unknown }).tools).toBeUndefined();
    expect(seen.options.reasoning).toBeUndefined();
    expect(seen.options.sessionId).toBe("sess-1");
    expect((seen.options.headers as Record<string, string>)["x-ad-context"]).toBe("none");
    expect(seen.options.signal).toBe(controller.signal);
  });

  test("returns a friendly error from an error stream event", async () => {
    const errorFinal = finalMessage("", "error", "connection error.");
    const ctx = {
      model,
      ...fakeSessionContext([{ role: "user", content: "hi", timestamp: 1 }]),
      modelRegistry: {
        streamSimple: () =>
          fakeStream(
            [
              { type: "start", partial: errorFinal },
              { type: "error", reason: "error", error: errorFinal },
            ],
            errorFinal,
          ),
      },
    };
    const result = await streamBtwAnswer({ ctx: ctx as never, question: "q", signal: new AbortController().signal });
    expect(result.error).toBe(CONNECTION_NOTICE);
  });

  test("keeps the stream error when result() rejects after the error event", async () => {
    const errorFinal = finalMessage("", "error", "connection error.");
    const ctx = {
      model,
      ...fakeSessionContext([{ role: "user", content: "hi", timestamp: 1 }]),
      modelRegistry: {
        streamSimple: () => ({
          async *[Symbol.asyncIterator]() {
            yield { type: "start", partial: errorFinal } as AssistantMessageEvent;
            yield { type: "error", reason: "error", error: errorFinal } as AssistantMessageEvent;
          },
          result: async () => {
            throw new Error("socket closed");
          },
        }),
      },
    };
    const result = await streamBtwAnswer({ ctx: ctx as never, question: "q", signal: new AbortController().signal });
    expect(result.error).toBe(CONNECTION_NOTICE);
  });

  test("synchronous setup failure is caught and explained", async () => {
    const ctx = {
      model,
      ...fakeSessionContext([{ role: "user", content: "hi", timestamp: 1 }]),
      modelRegistry: {
        streamSimple: () => {
          throw new Error("Provider is not configured: free-pi");
        },
      },
    };
    const result = await streamBtwAnswer({ ctx: ctx as never, question: "q", signal: new AbortController().signal });
    expect(result.error).toContain("not configured");
  });

  test("aborted stream reports aborted, not an error", async () => {
    const aborted = finalMessage("", "aborted");
    const ctx = {
      model,
      ...fakeSessionContext([{ role: "user", content: "hi", timestamp: 1 }]),
      modelRegistry: {
        streamSimple: () =>
          fakeStream(
            [
              { type: "start", partial: aborted },
              { type: "error", reason: "aborted", error: aborted },
            ],
            aborted,
          ),
      },
    };
    const result = await streamBtwAnswer({ ctx: ctx as never, question: "q", signal: new AbortController().signal });
    expect(result).toEqual({ text: "", aborted: true });
  });

  test("missing model returns a warning message", async () => {
    const ctx = {
      model: undefined,
      ...fakeSessionContext([]),
      modelRegistry: { streamSimple: () => fakeStream([], finalMessage("")) },
    };
    const result = await streamBtwAnswer({ ctx: ctx as never, question: "q", signal: new AbortController().signal });
    expect(result.error).toContain("No model selected");
  });
});

describe("btw errors and history", () => {
  test("btwErrorText hides HTML bodies and truncates very long errors", () => {
    expect(btwErrorText("")).toContain("failed");
    expect(btwErrorText("<html>502</html>")).toContain("failed");
    expect(btwErrorText("x".repeat(400)).length).toBeLessThanOrEqual(300);
  });

  test("rememberBtw caps the history and skips duplicates", () => {
    const state = createBtwState();
    for (let i = 0; i < 25; i++) rememberBtw(state, { question: `q${i}`, answer: `a${i}`, done: true });
    expect(state.history).toHaveLength(20);
    expect(state.history[0]?.question).toBe("q5");
    const last = state.history[state.history.length - 1]!;
    rememberBtw(state, last);
    expect(state.history).toHaveLength(20);
  });

  test("formatBtwExchange includes the question and answer/error", () => {
    expect(formatBtwExchange({ question: "q", answer: "a", done: true })).toBe("btw: q\n\na");
    expect(formatBtwExchange({ question: "q", answer: "", error: "bad", done: true })).toBe("btw: q\n\nbad");
  });
});

function notifyCtx() {
  const notes: Array<{ message: string; type?: string }> = [];
  return {
    notes,
    ctx: {
      mode: "print",
      hasUI: false,
      model,
      ui: {
        notify: (message: string, type?: string) => notes.push({ message, type }),
      },
    },
  };
}

describe("handleBtwCommand (non-TUI)", () => {
  test("asks the side question, remembers it, and notifies the answer", async () => {
    const { ctx, notes } = notifyCtx();
    const state = createBtwState();
    await handleBtwCommand("  what file? ", ctx as never, state, {
      streamAnswer: async () => ({ text: "  src/a.ts\n" }),
    });
    expect(notes).toEqual([{ message: "src/a.ts", type: "info" }]);
    expect(state.history).toEqual([{ question: "what file?", answer: "src/a.ts", done: true }]);
  });

  test("/btw with no question prints usage when there is no history", async () => {
    const { ctx, notes } = notifyCtx();
    await handleBtwCommand("", ctx as never, createBtwState());
    expect(notes).toEqual([{ message: BTW_USAGE_HINT, type: "info" }]);
  });

  test("/btw with no question replays the last side answer", async () => {
    const { ctx, notes } = notifyCtx();
    const state = createBtwState();
    rememberBtw(state, { question: "q?", answer: "a!", done: true });
    await handleBtwCommand("   ", ctx as never, state);
    expect(notes[0]?.message).toBe("btw: q?\n\na!");
  });

  test("missing model is refused with a warning", async () => {
    const { ctx, notes } = notifyCtx();
    (ctx as { model?: unknown }).model = undefined;
    await handleBtwCommand("q", ctx as never, createBtwState());
    expect(notes[0]?.type).toBe("warning");
    expect(notes[0]?.message).toContain("No model selected");
  });

  test("an aborted side request is not remembered as an answer", async () => {
    const { ctx, notes } = notifyCtx();
    const state = createBtwState();
    await handleBtwCommand("q", ctx as never, state, {
      streamAnswer: async () => ({ text: "", aborted: true }),
    });
    expect(notes).toEqual([{ message: "btw: cancelled", type: "info" }]);
    expect(state.history).toHaveLength(0);
  });

  test("side-request errors are shown as errors and not remembered", async () => {
    const { ctx, notes } = notifyCtx();
    const state = createBtwState();
    await handleBtwCommand("q", ctx as never, state, {
      streamAnswer: async () => ({ text: "", error: "boom" }),
    });
    expect(notes).toEqual([{ message: "btw: boom", type: "error" }]);
    expect(state.history).toHaveLength(0);
  });
});

const fakeTheme = {
  fg: (_color: string, s: string) => s,
  bold: (s: string) => s,
} as never;

const plainStyle: BtwOverlayStyle = {
  accent: (s) => s,
  border: (s) => s,
  dim: (s) => s,
  error: (s) => s,
  text: (s) => s,
  bold: (s) => s,
};

const plainAnswer = (answer: string, width: number) =>
  answer.split("\n").flatMap((line) => {
    if (!line) return [""];
    const out: string[] = [];
    for (let i = 0; i < line.length; i += width) out.push(line.slice(i, i + width));
    return out;
  });

describe("btw overlay", () => {
  test("renders a bordered box that fits the requested width", () => {
    const entry: BtwViewEntry = {
      question: "Which file owns the board?",
      answer: "It is src/board.ts.\nSecond line.",
      done: true,
    };
    const result = renderBtwOverlay(
      { entries: [entry], index: 0, scroll: 0, followEnd: false },
      40,
      24,
      plainStyle,
      plainAnswer,
    );
    expect(result.lines.length).toBeLessThanOrEqual(28);
    for (const line of result.lines) expect(visibleWidth(line)).toBeLessThanOrEqual(40);
    const text = result.lines.join("\n");
    expect(text).toContain("/btw");
    expect(text).toContain("Which file owns the board?");
    expect(text).toContain("src/board.ts.");
    expect(text).toContain("Space/Enter/Esc close");
  });

  test("fits a narrow, short terminal instead of forcing a wider box", () => {
    const entry: BtwViewEntry = { question: "q", answer: "answer", done: true };
    const result = renderBtwOverlay(
      { entries: [entry], index: 0, scroll: 0, followEnd: false },
      10,
      6,
      plainStyle,
      plainAnswer,
    );
    expect(result.lines.length).toBeLessThanOrEqual(6);
    for (const line of result.lines) expect(visibleWidth(line)).toBeLessThanOrEqual(10);
  });

  test("shows a loading line then scrolls long answers within the viewport", () => {
    const loading: BtwViewEntry = { question: "q", answer: "", done: false };
    const loadingRender = renderBtwOverlay(
      { entries: [loading], index: 0, scroll: 0, followEnd: true },
      40,
      24,
      plainStyle,
      plainAnswer,
    );
    expect(loadingRender.lines.join("\n")).toContain("Thinking…");

    const long: BtwViewEntry = {
      question: "long",
      answer: Array.from({ length: 60 }, (_, i) => `line ${i + 1}`).join("\n"),
      done: true,
    };
    let rendered = renderBtwOverlay(
      { entries: [long], index: 0, scroll: 0, followEnd: false },
      40,
      24,
      plainStyle,
      plainAnswer,
    );
    expect(rendered.maxScroll).toBeGreaterThan(0);
    expect(rendered.lines.join("\n")).toContain("line 1");
    expect(rendered.lines.join("\n")).not.toContain("line 60");
    const scrolled = renderBtwOverlay(
      { entries: [long], index: 0, scroll: rendered.maxScroll, followEnd: false },
      40,
      24,
      plainStyle,
      plainAnswer,
    );
    expect(scrolled.lines.join("\n")).toContain("line 60");
    rendered = renderBtwOverlay(
      { entries: [long], index: 0, scroll: 0, followEnd: true },
      40,
      24,
      plainStyle,
      plainAnswer,
    );
    expect(rendered.lines.join("\n")).toContain("line 60");
  });

  test("component closes on Space/Enter/Esc and pages history with Left/Right", () => {
    const entries: BtwViewEntry[] = [
      { question: "older", answer: "old answer", done: true },
      { question: "newer", answer: "new answer", done: true },
    ];
    let done = 0;
    let renders = 0;
    const component = createBtwOverlayComponent({
      entries,
      index: 1,
      theme: fakeTheme,
      tui: { requestRender: () => renders++, terminal: { rows: 24 } },
      done: () => done++,
    });
    component.render(50);
    expect(component.currentIndex()).toBe(1);
    component.handleInput("\x1b[D");
    expect(component.currentIndex()).toBe(0);
    expect(renders).toBe(1);
    component.handleInput("\x1b[C");
    expect(component.currentIndex()).toBe(1);
    component.handleInput(" ");
    expect(done).toBe(1);
    component.handleInput("\r");
    expect(done).toBe(1);
  });

  test("component scrolls with arrows and closes on Escape", () => {
    const entries: BtwViewEntry[] = [
      { question: "q", answer: Array.from({ length: 40 }, (_, i) => `row ${i}`).join("\n"), done: true },
    ];
    let done = 0;
    const component = createBtwOverlayComponent({
      entries,
      index: 0,
      theme: fakeTheme,
      tui: { requestRender: () => {}, terminal: { rows: 24 } },
      done: () => done++,
    });
    const before = component.render(40).join("\n");
    component.handleInput("\x1b[B");
    component.handleInput("\x1b[6~");
    const after = component.render(40).join("\n");
    expect(after).not.toBe(before);
    component.handleInput("\x1b");
    expect(done).toBe(1);
  });
});

describe("/btw TUI flow", () => {
  test("streams into an overlay, keeps it open until dismissed, and only then resolves", async () => {
    let component: ReturnType<typeof createBtwOverlayComponent> | undefined;
    let finished = false;
    let resolveStream: ((r: { text: string }) => void) | undefined;
    let overlayOptions: unknown;

    const ctx = {
      mode: "tui",
      hasUI: true,
      model,
      ui: {
        notify: () => {},
        custom: (
          factory: (tui: unknown, theme: unknown, kb: unknown, done: (r: undefined) => void) => unknown,
          options: unknown,
        ) => {
          overlayOptions = options;
          return new Promise((resolve) => {
            const done = (r: undefined) => {
              finished = true;
              resolve(r);
            };
            const built = factory({ requestRender: () => {}, terminal: { rows: 30 } }, fakeTheme, {}, done);
            component = built as ReturnType<typeof createBtwOverlayComponent>;
          });
        },
      },
    };
    const state = createBtwState();
    const promise = handleBtwCommand("what changed?", ctx as never, state, {
      streamAnswer: () =>
        new Promise((resolve) => {
          resolveStream = resolve;
        }),
    });
    await Promise.resolve();
    expect(component).toBeDefined();
    expect(overlayOptions).toEqual({
      overlay: true,
      overlayOptions: { anchor: "center", width: "80%", maxHeight: "80%", margin: 1 },
    });
    expect(component!.render(60).join("\n")).toContain("Thinking…");
    expect(finished).toBe(false);

    resolveStream?.({ text: "The parser." });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(component!.render(60).join("\n")).toContain("The parser.");
    expect(state.history).toHaveLength(1);
    expect(state.history[0]).toEqual({ question: "what changed?", answer: "The parser.", done: true });

    component!.handleInput(" ");
    await promise;
    expect(finished).toBe(true);
  });
});
