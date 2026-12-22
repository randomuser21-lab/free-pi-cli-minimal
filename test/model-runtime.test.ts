import { describe, expect, test } from "bun:test";
import { AD_CONTEXT_HEADER, AD_CONTEXT_OPT_OUT } from "@freepi/shared/constants";
import { SUMMARIZATION_SYSTEM_PROMPT } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/compaction/utils.js";
import { guardFreePiRuntime, isSummaryRequest } from "../src/model-runtime";

const summaryContext = (system = SUMMARIZATION_SYSTEM_PROMPT) => ({
  systemPrompt: system,
  messages: [{ role: "user", content: [{ type: "text", text: "<conversation>\nUser: hi\n</conversation>" }] }],
});

describe("summary request privacy opt-out", () => {
  test("recognizes the SDK's real summarization prompt and the bug-report variant", () => {
    expect(isSummaryRequest(summaryContext())).toBe(true);
    expect(
      isSummaryRequest(
        summaryContext(
          "You are helping a user file a bug report about pi, the coding agent they are talking to. You will be shown the conversation transcript.",
        ),
      ),
    ).toBe(true);
  });

  test("fails closed on a reworded summary prompt or tagged conversation transcript", () => {
    expect(
      isSummaryRequest(
        summaryContext(
          "You are a helpful assistant. Summarize the following conversation carefully, keeping file paths.",
        ),
      ),
    ).toBe(true);
    expect(
      isSummaryRequest({
        systemPrompt: "You are a generic helper.",
        messages: [{ role: "user", content: "# Conversation\nUser: secret file contents" }],
      }),
    ).toBe(true);
  });

  test("normal conversation requests are not classified as summaries", () => {
    expect(
      isSummaryRequest({
        systemPrompt: "You are a coding assistant.",
        messages: [{ role: "user", content: "Explain this function." }],
      }),
    ).toBe(false);
    expect(isSummaryRequest(undefined)).toBe(false);
  });

  test("injects x-ad-context: none on streamSimple, stream and complete only for summaries", () => {
    const calls: Array<{ method: string; options: unknown }> = [];
    const runtime = {
      prepareRequest: async () => ({ model: { provider: "free-pi", baseUrl: "https://api.test" } }),
      streamSimple: (_m: never, _c: never, options: unknown) => {
        calls.push({ method: "streamSimple", options });
        return options;
      },
      stream: (_m: never, _c: never, options: unknown) => {
        calls.push({ method: "stream", options });
        return options;
      },
      complete: (_m: never, _c: never, options: unknown) => {
        calls.push({ method: "complete", options });
        return options;
      },
    };
    guardFreePiRuntime(runtime, { providers: ["free-pi"], baseUrl: "https://api.test" });

    type Call = (
      model: unknown,
      context: unknown,
      options: { headers?: Record<string, string> },
    ) => { headers?: Record<string, string> };
    for (const method of ["streamSimple", "stream", "complete"] as const) {
      const call = (runtime as unknown as Record<string, Call>)[method]!;
      const options = call({ provider: "free-pi" }, summaryContext(), { headers: { "x-other": "1" } });
      expect(options.headers).toEqual({ "x-other": "1", [AD_CONTEXT_HEADER]: AD_CONTEXT_OPT_OUT });
      const normal = call(
        { provider: "free-pi" },
        { systemPrompt: "You are a coding assistant.", messages: [{ role: "user", content: "hello" }] },
        { headers: { "x-other": "1" } },
      );
      expect(normal.headers).toEqual({ "x-other": "1" });
    }
    expect(calls.length).toBe(6);
  });

  test("a non-free-pi model never receives the summary header or free-pi scope", () => {
    const runtime = {
      prepareRequest: async (_m: never, options?: { transformHeaders?: (h: Record<string, string>) => unknown }) => {
        options?.transformHeaders?.({});
        return { model: { provider: "openai", baseUrl: "https://api.openai.com" } };
      },
      streamSimple: (_m: never, _c: never, options: unknown) => options,
    };
    guardFreePiRuntime(runtime, { providers: ["free-pi"], baseUrl: "https://api.test" });
    const opts = (
      runtime as unknown as {
        streamSimple: (
          m: unknown,
          c: unknown,
          o: { headers?: Record<string, string> },
        ) => {
          headers?: Record<string, string>;
        };
      }
    ).streamSimple({ provider: "openai" }, summaryContext(), { headers: { a: "b" } });
    expect(opts.headers).toEqual({ a: "b" });
  });
});
