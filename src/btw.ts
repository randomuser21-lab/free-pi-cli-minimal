// /btw — ask a quick side question about the current session without adding it to
// the conversation history. Modeled on Claude Code's /btw:
//   - sees the full conversation (current system prompt + branch messages),
//   - has no tools, so it answers only from what is already in context,
//   - runs as its own model request, even while the agent is streaming,
//   - is ephemeral: nothing is appended to the session,
//   - streams the answer into a dismissible overlay (Space/Enter/Esc close),
//   - reuses the parent conversation's prompt-cache prefix (the system prompt and
//     history stay byte-identical; only the final user message changes),
//   - `/btw` without a question reopens the last side answer (←→ browses history).
import type { Context, Message } from "@earendil-works/pi-ai";
import { contentText, getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import type { ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { convertToLlm } from "@earendil-works/pi-coding-agent";
import { AD_CONTEXT_HEADER, AD_CONTEXT_OPT_OUT } from "@freepi/shared/constants";
import { type BtwExchange, type BtwViewEntry, createBtwOverlayComponent } from "./btw-overlay";
import { friendlyError } from "./error-notice";
import { friendlyThrown } from "./friendly-error";

export const BTW_DESCRIPTION = "Ask a quick side question about this conversation (not added to history).";
export const BTW_USAGE = "Usage: /btw <question>";
export const BTW_USAGE_HINT = `${BTW_USAGE} — ask a quick side question about this conversation without adding it to history.`;
export const BTW_NO_MODEL = "No model selected. Pick one with /model.";
export const BTW_HISTORY_LIMIT = 20;
export const BTW_PENDING_TOOL_RESULT = "(tool call still in progress; no result yet)";

export const BTW_INSTRUCTIONS = [
  "Quick side question about the current session.",
  "Answer it directly and concisely using only what is already in the conversation above.",
  "You have no tools for this reply: do not call tools, do not read files or run commands, and do not ask a follow-up question.",
  "If the conversation does not already contain the answer, say so in one sentence.",
].join(" ");

export type BtwHistoryEntry = BtwExchange;
export type { BtwViewEntry };

export interface BtwState {
  history: BtwHistoryEntry[];
}

export function createBtwState(): BtwState {
  return { history: [] };
}

export function rememberBtw(state: BtwState, exchange: BtwHistoryEntry): void {
  if (state.history.includes(exchange)) return;
  state.history.push(exchange);
  if (state.history.length > BTW_HISTORY_LIMIT) state.history.splice(0, state.history.length - BTW_HISTORY_LIMIT);
}

export function btwQuestionText(question: string): string {
  return `<btw>\n${BTW_INSTRUCTIONS}\n\nQuestion: ${question.trim()}\n</btw>`;
}

/**
 * Close tool calls that have no result yet (a /btw asked while a tool is still
 * running). OpenAI-compatible and Anthropic-style providers reject an assistant
 * tool_calls message that is not followed by its tool results, so add neutral
 * placeholders; they only complete the transcript shape for the side request.
 */
export function closePendingToolCalls(messages: readonly Message[], now = Date.now()): Message[] {
  const closed: Message[] = [];
  let pending = new Map<string, string>();
  const flush = () => {
    for (const [toolCallId, toolName] of pending) {
      closed.push({
        role: "toolResult",
        toolCallId,
        toolName,
        content: [{ type: "text", text: BTW_PENDING_TOOL_RESULT }],
        isError: false,
        timestamp: now,
      });
    }
    pending = new Map();
  };

  for (const message of messages) {
    if (message.role === "assistant") {
      // A later assistant turn means earlier tool calls never got results: close them in place.
      flush();
      closed.push(message);
      for (const block of message.content) {
        if (block.type === "toolCall" && typeof block.id === "string") pending.set(block.id, block.name);
      }
    } else if (message.role === "toolResult") {
      if (pending.size > 0 && !pending.has(message.toolCallId)) flush();
      pending.delete(message.toolCallId);
      closed.push(message);
    } else {
      // tool results must directly follow their assistant tool_calls, before any user/system message.
      flush();
      closed.push(message);
    }
  }
  flush();
  return closed;
}

type BtwContextSource = Pick<ExtensionContext, "sessionManager" | "getSystemPrompt">;

/** Build the provider context for one side question: current prompt + branch history + question, no tools. */
export function buildBtwContext(ctx: BtwContextSource, question: string, now = Date.now()): Context {
  const projected = ctx.sessionManager.buildSessionProjection();
  const llm = convertToLlm(projected.messages);
  const systemPrompt = getCurrentSystemPrompt(llm) || ctx.getSystemPrompt();
  const messages = closePendingToolCalls(
    llm.filter((message) => message.role !== "system"),
    now,
  );
  messages.push({
    role: "user",
    content: [{ type: "text", text: btwQuestionText(question) }],
    timestamp: now,
  });
  return { systemPrompt, messages };
}

export interface BtwStreamOptions {
  ctx: Pick<ExtensionContext, "model" | "modelRegistry" | "sessionManager" | "getSystemPrompt">;
  question: string;
  signal: AbortSignal;
  onUpdate?: (answer: string) => void;
  /** Injected in tests; defaults to Date.now. */
  now?: () => number;
}

export interface BtwStreamResult {
  text: string;
  error?: string;
  aborted?: boolean;
}

export function btwErrorText(raw: string | undefined): string {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) return "The side question failed. Try again.";
  const friendly = friendlyError(trimmed);
  if (friendly) return friendly;
  if (trimmed.startsWith("<")) return "The side question failed. Try again.";
  return trimmed.length > 300 ? `${trimmed.slice(0, 299)}…` : trimmed;
}

function thrownBtwError(err: unknown): string {
  if (err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError")) return friendlyThrown(err);
  const raw = err instanceof Error ? err.message : String(err);
  return btwErrorText(raw);
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

/** Stream one side question through the session's current model without touching the session. */
export async function streamBtwAnswer(opts: BtwStreamOptions): Promise<BtwStreamResult> {
  const { ctx, question, signal, onUpdate } = opts;
  const model = ctx.model;
  if (!model) return { text: "", error: BTW_NO_MODEL };

  let stream: ReturnType<ExtensionContext["modelRegistry"]["streamSimple"]>;
  try {
    // Omitting reasoning is pi's "off" thinking level (see Agent's stream call).
    stream = ctx.modelRegistry.streamSimple(model, buildBtwContext(ctx, question, opts.now?.() ?? Date.now()), {
      signal,
      // Side requests never become ad context for older conversation text.
      headers: { [AD_CONTEXT_HEADER]: AD_CONTEXT_OPT_OUT },
      sessionId: ctx.sessionManager.getSessionId(),
    });
  } catch (err) {
    return { text: "", error: thrownBtwError(err) };
  }

  let text = "";
  let streamError: string | undefined;
  try {
    for await (const event of stream) {
      if (event.type === "text_delta") {
        text += event.delta;
        onUpdate?.(text);
      } else if (event.type === "error") {
        streamError = event.error.errorMessage ?? "The side question failed.";
      }
    }
    const final = await stream.result();
    if (final.stopReason === "aborted" || signal.aborted) return { text, aborted: true };
    if (final.stopReason === "error") streamError ??= final.errorMessage;
    const finalText = contentText(final.content);
    if (!streamError && finalText && finalText !== text) {
      text = finalText;
      onUpdate?.(text);
    }
  } catch (err) {
    if (signal.aborted || isAbortError(err)) return { text, aborted: true };
    if (streamError) return { text, error: btwErrorText(streamError) };
    return { text, error: thrownBtwError(err) };
  }
  if (streamError) return { text, error: btwErrorText(streamError) };
  if (!text.trim()) return { text: "", error: "The model returned no answer. Try again." };
  return { text };
}

function notify(ctx: ExtensionCommandContext, message: string, type: "info" | "warning" | "error" = "info"): void {
  try {
    ctx.ui?.notify?.(message, type);
  } catch {
    // A failed notice must never break the command.
  }
}

export function formatBtwExchange(exchange: BtwHistoryEntry): string {
  return `btw: ${exchange.question}\n\n${exchange.error ? exchange.error : exchange.answer}`;
}

interface ShowBtwOverlayOptions {
  streamAnswer: typeof streamBtwAnswer;
  live?: { entry: BtwHistoryEntry; state: BtwState };
}

async function showBtwOverlay(
  ctx: ExtensionCommandContext,
  entries: readonly BtwHistoryEntry[],
  startIndex: number,
  opts: ShowBtwOverlayOptions,
): Promise<void> {
  const custom = (ctx.ui as { custom?: ExtensionCommandContext["ui"]["custom"] } | undefined)?.custom;
  if (typeof custom !== "function") return;
  let closed = false;
  let controller: AbortController | undefined;

  await custom<undefined>(
    (tui, theme, _kb, done) => {
      const close = () => {
        if (closed) return;
        closed = true;
        controller?.abort();
        done(undefined);
      };
      const component = createBtwOverlayComponent({
        entries,
        index: startIndex,
        theme,
        tui,
        done: close,
        onDispose: () => {
          closed = true;
          controller?.abort();
        },
      });
      if (opts.live && !closed) {
        const { entry, state } = opts.live;
        controller = new AbortController();
        void opts
          .streamAnswer({
            ctx,
            question: entry.question,
            signal: controller.signal,
            onUpdate: (text) => {
              if (closed) return;
              entry.answer = text;
              component.refresh();
            },
          })
          .then((result) => {
            if (closed) return;
            entry.done = true;
            if (result.aborted) {
              if (!entry.answer.trim()) entry.answer = "Cancelled.";
            } else if (result.error) {
              entry.error = result.error;
            } else {
              entry.answer = result.text.trim() || "(no answer)";
            }
            if (!result.aborted) rememberBtw(state, entry);
            component.refresh();
          });
      }
      return component;
    },
    { overlay: true, overlayOptions: { anchor: "center", width: "80%", maxHeight: "80%", margin: 1 } },
  );
}

export interface BtwCommandIo {
  /** Injected in tests; defaults to streamBtwAnswer. */
  streamAnswer?: typeof streamBtwAnswer;
}

export async function handleBtwCommand(
  args: string,
  ctx: ExtensionCommandContext,
  state: BtwState,
  io: BtwCommandIo = {},
): Promise<void> {
  const question = args.trim();
  const streamAnswer = io.streamAnswer ?? streamBtwAnswer;
  const custom = (ctx.ui as { custom?: ExtensionCommandContext["ui"]["custom"] } | undefined)?.custom;
  const canOverlay = ctx.mode === "tui" && ctx.hasUI === true && typeof custom === "function";

  if (!question) {
    if (state.history.length === 0) {
      notify(ctx, BTW_USAGE_HINT, "info");
      return;
    }
    if (!canOverlay) {
      notify(ctx, formatBtwExchange(state.history[state.history.length - 1]!), "info");
      return;
    }
    await showBtwOverlay(ctx, state.history, state.history.length - 1, { streamAnswer });
    return;
  }

  if (!ctx.model) {
    notify(ctx, BTW_NO_MODEL, "warning");
    return;
  }

  if (!canOverlay) {
    const controller = new AbortController();
    const result = await streamAnswer({ ctx, question, signal: controller.signal });
    if (result.error) {
      notify(ctx, `btw: ${result.error}`, "error");
      return;
    }
    if (result.aborted) {
      notify(ctx, "btw: cancelled", "info");
      return;
    }
    const exchange: BtwHistoryEntry = { question, answer: result.text.trim() || "(no answer)", done: true };
    rememberBtw(state, exchange);
    notify(ctx, exchange.answer, "info");
    return;
  }

  const live: BtwHistoryEntry = { question, answer: "", done: false };
  const entries = [...state.history, live];
  await showBtwOverlay(ctx, entries, entries.length - 1, {
    streamAnswer,
    live: { entry: live, state },
  });
}
