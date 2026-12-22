import { describe, expect, test } from "bun:test";
import { runAgentLoop } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";

const usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const model = {
  id: "fake",
  name: "fake",
  api: "openai-completions",
  provider: "fake",
  baseUrl: "",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 100_000,
  maxTokens: 1_000,
};

function timeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error(label)), ms);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

describe("early parallel tool execution", () => {
  test("starts the first tool while the assistant stream is still writing later tool calls", async () => {
    const events: string[] = [];
    let firstStarted: () => void = () => {};
    const firstToolStarted = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });
    const tool = (name: string) => ({
      name,
      label: name,
      description: name,
      parameters: Type.Object({ n: Type.Number() }),
      execute: async () => {
        events.push(`exec:${name}`);
        if (name === "t1") firstStarted();
        await new Promise((resolve) => setTimeout(resolve, 5));
        return { content: [{ type: "text", text: name }], terminate: true };
      },
    });

    const partial = {
      role: "assistant",
      content: [] as Array<Record<string, unknown>>,
      api: "openai-completions",
      provider: "fake",
      model: "fake",
      usage,
      stopReason: "pending",
      timestamp: Date.now(),
    };
    const block1 = { type: "toolCall" as const, id: "c1", name: "t1", arguments: { n: 1 } };
    const block2 = { type: "toolCall" as const, id: "c2", name: "t2", arguments: { n: 2 } };
    const final = {
      ...partial,
      content: [block1, block2],
      stopReason: "toolUse",
    };
    const fakeResponse = {
      async *[Symbol.asyncIterator]() {
        yield { type: "start", partial };
        yield {
          type: "toolcall_start",
          contentIndex: 0,
          partial: { ...partial, content: [block1] },
        };
        yield {
          type: "toolcall_end",
          contentIndex: 0,
          toolCall: block1,
          partial: { ...partial, content: [block1] },
        };
        events.push("stream:after-t1");
        await timeout(firstToolStarted, 1_000, "first tool did not start before the next tool call");
        events.push("stream:after-wait");
        yield {
          type: "toolcall_end",
          contentIndex: 1,
          toolCall: block2,
          partial: { ...partial, content: [block1, block2] },
        };
        yield { type: "done", reason: "toolUse", message: final };
      },
      async result() {
        return final;
      },
    };

    const messages = await runAgentLoop(
      [{ role: "user", content: "run both", timestamp: Date.now() }] as never,
      {
        messages: [{ role: "system", content: "sys", timestamp: 0 }],
        tools: [tool("t1"), tool("t2")],
      } as never,
      { model, convertToLlm: (items: unknown[]) => items } as never,
      async (event) => {
        if (event.type === "tool_execution_start") events.push(`start:${event.toolCallId}`);
      },
      undefined,
      async () => fakeResponse as never,
    );

    expect(events.indexOf("start:c1")).toBeLessThan(events.indexOf("stream:after-t1"));
    expect(events.indexOf("exec:t1")).toBeLessThan(events.indexOf("stream:after-wait"));
    expect(events).toContain("start:c2");
    expect(messages.filter((message) => message.role === "toolResult")).toHaveLength(2);
  });
});
