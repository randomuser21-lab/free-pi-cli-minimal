// Model runtime for free-pi sessions: pi's auth.json credential store, plus a per-request
// guard that (a) runs pi's header hooks inside freePiRequestScope — true only when the
// request's provider is free-pi's AND its endpoint is the free-pi API base, so free-pi's
// JWT and metadata headers go only there; (b) refuses a free-pi provider whose endpoint
// was moved away from that base (its config carries the JWT as its key); (c) marks
// side/summary requests to free-pi with x-ad-context: none, so older conversation text
// is never kept as ad context.
import { join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { freePiRequestScope } from "@freepi/pi-ads";
import { AD_CONTEXT_HEADER, AD_CONTEXT_OPT_OUT } from "@freepi/shared/constants";

const trimSlash = (u: string | undefined) => (u ?? "").replace(/\/+$/, "");

/** pi's side requests that serialize the conversation into one new message (compaction, branch summaries). */
const SIDE_REQUEST_PROMPTS = [
  "You are a context summarization assistant.",
  "You are helping a user file a bug report about pi",
];
const SUMMARY_SYSTEM_RE = /\b(?:summari[sz](?:e|ation)|summary|bug report)\b/i;
const SUMMARY_CONVO_RE = /\b(?:conversation|transcript)\b/i;
const SUMMARY_USER_RE = /^(?:#\s*Conversation\b|<conversation>|<previous-summary>)/i;

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((p) => (typeof p === "string" ? p : ((p as { text?: unknown })?.text as string) || "")).join("");
  }
  return "";
}

export function isSummaryRequest(
  context: { systemPrompt?: unknown; messages?: ReadonlyArray<{ role?: string; content?: unknown }> } | undefined,
): boolean {
  const first = context?.messages?.[0];
  const systemRaw =
    typeof context?.systemPrompt === "string"
      ? context.systemPrompt
      : first?.role === "system"
        ? first.content
        : undefined;
  const system = contentText(systemRaw);
  if (SIDE_REQUEST_PROMPTS.some((p) => system.startsWith(p))) return true;
  // Fail closed if the SDK rewords its summary prompt: a system request about summarizing a conversation/transcript still opts out.
  if (SUMMARY_SYSTEM_RE.test(system) && SUMMARY_CONVO_RE.test(system)) return true;
  // Structural check: compaction and branch summaries serialize the whole transcript into one tagged user message.
  for (const message of context?.messages ?? []) {
    if (message.role === "system") continue;
    if (SUMMARY_USER_RE.test(contentText(message.content).trimStart())) return true;
  }
  return false;
}

export interface GuardableRuntime {
  prepareRequest(
    model: never,
    options?: { transformHeaders?: (h: Record<string, string>) => unknown },
  ): Promise<{ model: { provider: string; baseUrl?: string } }>;
  streamSimple(
    model: never,
    context: Parameters<typeof isSummaryRequest>[0],
    options?: { headers?: Record<string, string> },
  ): unknown;
  stream?: (...args: any[]) => unknown;
  complete?: (...args: any[]) => unknown;
}

export function guardFreePiRuntime(
  runtime: GuardableRuntime,
  freePi: { providers: readonly string[]; baseUrl: string },
): void {
  const prepare = runtime.prepareRequest.bind(runtime) as GuardableRuntime["prepareRequest"];
  const freePiBase = trimSlash(freePi.baseUrl);
  (runtime as { prepareRequest: unknown }).prepareRequest = async (
    model: { provider: string; baseUrl?: string },
    options?: { transformHeaders?: (h: Record<string, string>) => unknown },
  ) => {
    const ours = freePi.providers.includes(model.provider);
    const toFreePi = ours && trimSlash(model.baseUrl) === freePiBase;
    const transform = options?.transformHeaders;
    const scoped = transform
      ? {
          ...options,
          transformHeaders: (h: Record<string, string>) => freePiRequestScope.run(toFreePi, () => transform(h)),
        }
      : options;
    const prepared = await prepare(model as never, scoped);
    if (ours && trimSlash(prepared.model.baseUrl) !== freePiBase) {
      throw new Error(
        `Refused: Freepi's model is configured to send requests to ${prepared.model.baseUrl}, not ${freePiBase}. Nothing was sent.`,
      );
    }
    return prepared;
  };
  const withSummaryOptOut = (
    model: { provider: string },
    context: Parameters<typeof isSummaryRequest>[0],
    options?: { headers?: Record<string, string> },
  ) =>
    freePi.providers.includes(model.provider) && isSummaryRequest(context)
      ? { ...options, headers: { ...options?.headers, [AD_CONTEXT_HEADER]: AD_CONTEXT_OPT_OUT } }
      : options;
  const wrap = <T extends (...args: any[]) => unknown>(name: keyof GuardableRuntime) => {
    const target = (runtime as unknown as Record<string, T | undefined>)[name as string];
    if (typeof target !== "function") return;
    const original = target.bind(runtime);
    (runtime as unknown as Record<string, unknown>)[name as string] = (
      model: { provider: string },
      context: Parameters<typeof isSummaryRequest>[0],
      options?: { headers?: Record<string, string> },
    ) => original(model as never, context, withSummaryOptOut(model, context, options));
  };
  wrap<GuardableRuntime["streamSimple"]>("streamSimple");
  wrap<(...args: any[]) => unknown>("stream");
  wrap<(...args: any[]) => unknown>("complete");
}

export async function createFreePiModelRuntime(o: {
  agentDir: string;
  freePi: { providers: readonly string[]; baseUrl: string };
}): Promise<ModelRuntime> {
  const runtime = await ModelRuntime.create({
    authPath: join(o.agentDir, "auth.json"),
    modelsPath: join(o.agentDir, "models.json"),
  });
  guardFreePiRuntime(runtime as never, o.freePi);
  return runtime;
}
