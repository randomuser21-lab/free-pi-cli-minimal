import { describe, expect, test } from "bun:test";
import { postByoTurn, reportExperiment } from "../src/experiment-telemetry";

describe("experiment telemetry", () => {
  test("postByoTurn sends only the provider id with the current token and hardens redirects", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    let resolveSent!: () => void;
    const sent = new Promise<void>((resolve) => {
      resolveSent = resolve;
    });
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), init: init ?? {} });
      resolveSent();
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    postByoTurn({
      baseUrl: "https://api.test",
      getToken: async () => "jwt-1",
      provider: "openai",
      fetchImpl,
    });
    await sent;
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.test/telemetry/byo-turn");
    expect(calls[0]!.init.method).toBe("POST");
    expect(calls[0]!.init.redirect).toBe("error");
    expect(calls[0]!.init.headers).toEqual({
      authorization: "Bearer jwt-1",
      "content-type": "application/json",
    });
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ provider: "openai" });
  });

  test("postByoTurn swallows token and network failures", async () => {
    postByoTurn({
      baseUrl: "https://api.test",
      getToken: () => {
        throw new Error("no token");
      },
      provider: "openai",
    });
    postByoTurn({
      baseUrl: "https://api.test",
      getToken: () => "jwt",
      provider: "openai",
      fetchImpl: (async () => {
        throw new Error("offline");
      }) as unknown as typeof fetch,
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
  });

  test("reportExperiment posts the event with its extra fields", async () => {
    let body: unknown;
    reportExperiment({
      baseUrl: "https://api.test",
      jwt: "jwt-2",
      experiment: "first_task",
      event: "shown",
      extra: { arm: "a" },
      fetchImpl: (async (_input: string | URL | Request, init?: RequestInit) => {
        body = JSON.parse(String(init?.body));
        return new Response(null, { status: 204 });
      }) as typeof fetch,
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(body).toEqual({ experiment: "first_task", event: "shown", arm: "a" });
  });
});
