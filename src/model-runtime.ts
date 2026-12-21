// Model runtime for free-pi sessions: pi's auth.json credential store, plus a per-request
// guard that (a) runs pi's header hooks inside freePiRequestScope — true only when the
// request's provider is free-pi's AND its endpoint is the free-pi API base, so free-pi's
// JWT and metadata headers go only there; (b) refuses a free-pi provider whose endpoint
// was moved away from that base (its config carries the JWT as its key); (c) marks
// side/summary requests to free-pi with x-ad-context: none, so older conversation text
// is never kept as ad context; (d) applies the secret-shield runtime guard when enabled.
import { join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { AD_CONTEXT_HEADER, AD_CONTEXT_OPT_OUT } from "@freepi/shared";
import { freePiRequestScope } from "@freepi/pi-ads";
import { guardSecretShieldRuntime, type SecretShield } from "./secret-shield";

const trimSlash = (u: string | undefined) => (u ?? "").replace(/\/+$/, "");

/** pi's side requests that serialize the conversation into one new message (compaction, branch summaries, bug-report summaries). */
const SIDE_REQUEST_PROMPTS = ["You are a context summarization assistant.", "You are helping a user file a bug report about pi"];
export function isSummaryRequest(context: { systemPrompt?: unknown; messages?: ReadonlyArray<{ role?: string; content?: unknown }> } | undefined): boolean {
  const first = context?.messages?.[0];
  const raw = typeof context?.systemPrompt === "string" ? context.systemPrompt : first?.role === "system" ? first.content : undefined;
  const text = typeof raw === "string" ? raw : Array.isArray(raw) ? raw.map((p) => (p as { text?: string }).text ?? "").join("") : "";
  return SIDE_REQUEST_PROMPTS.some((p) => text.startsWith(p));
}

interface GuardableRuntime {
  prepareRequest(model: never, options?: { transformHeaders?: (h: Record<string, string>) => unknown }): Promise<{ model: { provider: string; baseUrl?: string } }>;
  streamSimple(model: never, context: Parameters<typeof isSummaryRequest>[0], options?: { headers?: Record<string, string> }): unknown;
}

function guardFreePiRuntime(runtime: GuardableRuntime, freePi: { providers: readonly string[]; baseUrl: string }): void {
  const prepare = runtime.prepareRequest.bind(runtime) as GuardableRuntime["prepareRequest"];
  const freePiBase = trimSlash(freePi.baseUrl);
  (runtime as { prepareRequest: unknown }).prepareRequest = async (model: { provider: string; baseUrl?: string }, options?: { transformHeaders?: (h: Record<string, string>) => unknown }) => {
    const ours = freePi.providers.includes(model.provider);
    const toFreePi = ours && trimSlash(model.baseUrl) === freePiBase;
    const transform = options?.transformHeaders;
    const scoped = transform ? { ...options, transformHeaders: (h: Record<string, string>) => freePiRequestScope.run(toFreePi, () => transform(h)) } : options;
    const prepared = await prepare(model as never, scoped);
    if (ours && trimSlash(prepared.model.baseUrl) !== freePiBase) {
      throw new Error(`Refused: Freepi's model is configured to send requests to ${prepared.model.baseUrl}, not ${freePiBase}. Nothing was sent.`);
    }
    return prepared;
  };
  const streamSimple = (runtime as unknown as { streamSimple: GuardableRuntime["streamSimple"] }).streamSimple.bind(runtime);
  (runtime as unknown as { streamSimple: unknown }).streamSimple = (model: { provider: string }, context: Parameters<typeof isSummaryRequest>[0], options?: { headers?: Record<string, string> }) =>
    freePi.providers.includes(model.provider) && isSummaryRequest(context)
      ? streamSimple(model as never, context, { ...options, headers: { ...options?.headers, [AD_CONTEXT_HEADER]: AD_CONTEXT_OPT_OUT } })
      : streamSimple(model as never, context, options);
}

export async function createFreePiModelRuntime(o: {
  agentDir: string;
  freePi: { providers: readonly string[]; baseUrl: string };
  secretShield?: SecretShield;
}): Promise<ModelRuntime> {
  const runtime = await ModelRuntime.create({ authPath: join(o.agentDir, "auth.json"), modelsPath: join(o.agentDir, "models.json") });
  guardFreePiRuntime(runtime as never, o.freePi);
  if (o.secretShield) guardSecretShieldRuntime(runtime as never, o.secretShield, o.freePi.providers);
  return runtime;
}
