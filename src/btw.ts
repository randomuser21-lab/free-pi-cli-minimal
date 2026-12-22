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
export const BTW_ANSWER_CHAR_LIMIT = 32_000;
export const BTW_HISTORY_CHAR_LIMIT = 256_000;
export const BTW_RENDER_THROTTLE_MS = 50;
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
  /** Identities currently deduplicated in history (source entries and their capped copies). */
  seen?: WeakSet<BtwHistoryEntry>;
  /** Maps a capped history copy back to its source entry so eviction forgets both. */
  origins?: WeakMap<BtwHistoryEntry, BtwHistoryEntry>;
}

export function createBtwState(): BtwState {
  return { history: [], seen: new WeakSet(), origins: new WeakMap() };
}

const btwGraphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function truncateBtwText(text: string, maxLength: number): string {
  if (maxLength <= 0) return "";
  if (text.length <= maxLength) return text;
  const budget = maxLength - 1;
  let out = "";
  for (const { segment } of btwGraphemeSegmenter.segment(text)) {
    if (out.length + segment.length > budget) break;
    out += segment;
  }
  return `${out}…`;
}

function btwEntryChars(entry: BtwHistoryEntry): number {
  return entry.question.length + entry.answer.length + (entry.error?.length ?? 0);
}

export function rememberBtw(state: BtwState, exchange: BtwHistoryEntry): void {
  const seen = (state.seen ??= new WeakSet());
  const origins = (state.origins ??= new WeakMap());
  if (seen.has(exchange) || state.history.includes(exchange)) return;
  const answer = truncateBtwText(exchange.answer, BTW_ANSWER_CHAR_LIMIT);
  const stored = answer === exchange.answer ? exchange : { ...exchange, answer };
  seen.add(exchange);
  seen.add(stored);
  if (stored !== exchange) origins.set(stored, exchange);
  state.history.push(stored);
  const forget = (removed: BtwHistoryEntry) => {
    const source = origins.get(removed);
    origins.delete(removed);
    seen.delete(removed);
    if (source) seen.delete(source);
  };
  let totalChars = 0;
  for (const entry of state.history) totalChars += btwEntryChars(entry);
  while (state.history.length > BTW_HISTORY_LIMIT) {
    const removed = state.history.shift()!;
    totalChars -= btwEntryChars(removed);
    forget(removed);
  }
  while (state.history.length > 1 && totalChars > BTW_HISTORY_CHAR_LIMIT) {
    const removed = state.history.shift()!;
    totalChars -= btwEntryChars(removed);
    forget(removed);
  }
}

export function btwQuestionText(question: string): string {
  const safe = question
    .trim()
    .replace(/<(\/?)btw/gi, (match, slash: string) => `<\\${slash}${match.slice(1 + slash.length)}`);
  return `<btw>\n${BTW_INSTRUCTIONS}\n\nQuestion: ${safe}\n</btw>`;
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
  let droppedResults = new Set<string>();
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
      // An interrupted/failed turn is dropped by pi's transformMessages; keep its tool results out too so no
      // orphaned toolResult is sent to the provider.
      if (message.stopReason === "aborted" || message.stopReason === "error") {
        for (const block of message.content) {
          if (block.type !== "toolCall") continue;
          const id = typeof block.id === "string" ? block.id : block.id == null ? "" : String(block.id);
          if (id) droppedResults.add(id);
        }
        continue;
      }
      closed.push(message);
      for (const block of message.content) {
        if (block.type !== "toolCall") continue;
        const id = typeof block.id === "string" ? block.id : block.id == null ? "" : String(block.id);
        if (id) pending.set(id, block.name);
      }
    } else if (message.role === "toolResult") {
      const resultId = typeof message.toolCallId === "string" ? message.toolCallId : String(message.toolCallId ?? "");
      if (droppedResults.delete(resultId)) continue;
      if (pending.size > 0 && !pending.has(resultId)) flush();
      pending.delete(resultId);
      closed.push(message);
    } else {
      // tool results must directly follow their assistant tool_calls, before any user/system message.
      flush();
      droppedResults = new Set();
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
  /** Fresh JWT for free-pi providers (after an in-session /login). */
  apiKey?: string;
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

  // Own signal so a failed request can cancel its in-flight HTTP stream while still forwarding external aborts.
  const requestController = new AbortController();
  const forwardAbort = () => {
    if (!requestController.signal.aborted) requestController.abort(signal.reason);
  };
  if (signal.aborted) forwardAbort();
  else signal.addEventListener("abort", forwardAbort, { once: true });
  const abortRequest = () => {
    if (!requestController.signal.aborted) requestController.abort();
  };

  let stream: ReturnType<ExtensionContext["modelRegistry"]["streamSimple"]>;
  try {
    // Omitting reasoning is pi's "off" thinking level (see Agent's stream call).
    stream = ctx.modelRegistry.streamSimple(model, buildBtwContext(ctx, question, opts.now?.() ?? Date.now()), {
      signal: requestController.signal,
      // Side requests never become ad context for older conversation text.
      headers: { [AD_CONTEXT_HEADER]: AD_CONTEXT_OPT_OUT },
      sessionId: ctx.sessionManager.getSessionId(),
      ...(opts.apiKey ? { apiKey: opts.apiKey } : {}),
    });
  } catch (err) {
    signal.removeEventListener("abort", forwardAbort);
    abortRequest();
    return { text: "", error: thrownBtwError(err) };
  }

  let text = "";
  let streamError: string | undefined;
  let aborted = false;
  let failure: string | undefined;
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
    if (final.stopReason === "aborted" || signal.aborted) {
      aborted = true;
    } else {
      if (final.stopReason === "error") streamError ??= final.errorMessage;
      const finalText = contentText(final.content);
      if (!streamError && finalText && finalText !== text) {
        text = finalText;
        onUpdate?.(text);
      }
    }
  } catch (err) {
    if (signal.aborted || isAbortError(err)) {
      aborted = true;
    } else {
      abortRequest();
      failure = streamError ? btwErrorText(streamError) : thrownBtwError(err);
    }
  } finally {
    signal.removeEventListener("abort", forwardAbort);
  }
  if (aborted) {
    abortRequest();
    return { text, aborted: true };
  }
  if (failure) return { text, error: failure };
  if (streamError) {
    abortRequest();
    return { text, error: btwErrorText(streamError) };
  }
  if (!text.trim()) {
    abortRequest();
    return { text: "", error: "The model returned no answer. Try again." };
  }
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
  let updateTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingAnswer: string | undefined;
  const clearUpdateTimer = () => {
    if (updateTimer !== undefined) {
      clearTimeout(updateTimer);
      updateTimer = undefined;
    }
    pendingAnswer = undefined;
  };

  await custom<undefined>(
    (tui, theme, _kb, done) => {
      const close = () => {
        if (closed) return;
        closed = true;
        clearUpdateTimer();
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
          clearUpdateTimer();
          controller?.abort();
        },
      });
      if (opts.live && !closed) {
        const { entry, state } = opts.live;
        controller = new AbortController();
        const flushAnswer = () => {
          updateTimer = undefined;
          if (closed || pendingAnswer === undefined) return;
          entry.answer = pendingAnswer;
          pendingAnswer = undefined;
          component.refresh();
        };
        void opts
          .streamAnswer({
            ctx,
            question: entry.question,
            signal: controller.signal,
            // Coalesce token deltas; the completed answer below always flushes immediately.
            onUpdate: (text) => {
              if (closed) return;
              pendingAnswer = text;
              if (updateTimer === undefined) {
                updateTimer = setTimeout(flushAnswer, BTW_RENDER_THROTTLE_MS);
                (updateTimer as { unref?: () => void }).unref?.();
              }
            },
          })
          .then((result) => {
            const pending = pendingAnswer;
            clearUpdateTimer();
            if (closed) return;
            entry.done = true;
            if (result.aborted) {
              const partial = pending?.trim() ? pending : result.text;
              if (partial.trim()) entry.answer = partial;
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
  /** Returns a fresh JWT for free-pi providers. */
  getToken?: () => string | Promise<string>;
  /** Called after a successful answer (to refresh the allowance). */
  onAnswered?: () => void | Promise<void>;
}

export async function handleBtwCommand(
  args: string,
  ctx: ExtensionCommandContext,
  state: BtwState,
  io: BtwCommandIo = {},
): Promise<void> {
  const question = args.trim();
  const rawStreamAnswer = io.streamAnswer ?? streamBtwAnswer;
  const streamAnswer: typeof streamBtwAnswer = async (streamOpts) => {
    let apiKey: string | undefined;
    if (
      io.getToken &&
      (streamOpts.ctx.model?.provider === "free-pi" || streamOpts.ctx.model?.provider === "free-pi-defense")
    ) {
      try {
        apiKey = await io.getToken();
      } catch {
        apiKey = undefined;
      }
    }
    const result = await rawStreamAnswer({ ...streamOpts, ...(apiKey ? { apiKey } : {}) });
    if (!result.error && !result.aborted) {
      try {
        await io.onAnswered?.();
      } catch {
        // refreshing the allowance is best-effort
      }
    }
    return result;
  };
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
    const upstream = ctx.signal;
    const onAbort = () => controller.abort(upstream?.reason);
    if (upstream) {
      if (upstream.aborted) controller.abort(upstream.reason);
      else upstream.addEventListener("abort", onAbort, { once: true });
    }
    let result: Awaited<ReturnType<typeof streamAnswer>>;
    try {
      result = await streamAnswer({ ctx, question, signal: controller.signal });
    } finally {
      upstream?.removeEventListener("abort", onAbort);
    }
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
