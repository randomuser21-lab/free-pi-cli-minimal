// Unit test for the tool-guard extension's handler. Same
// fake-ExtensionAPI technique (a Proxy recording `.on()` registrations) —
// this file only needs the "tool_call" hook.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ToolCallEvent, ToolCallEventResult } from "@earendil-works/pi-coding-agent";
import { createToolGuardExtension, credentialAccessReason } from "../src/tool-guard";

type Handler = (event: ToolCallEvent) => ToolCallEventResult | undefined | Promise<ToolCallEventResult | undefined>;

function createFakePi(): { pi: ExtensionAPI; handlers: Map<string, Handler[]> } {
  const handlers = new Map<string, Handler[]>();
  const pi = new Proxy(
    {},
    {
      get(_target, prop: string) {
        if (prop === "on") {
          return (event: string, handler: Handler) => {
            const list = handlers.get(event) ?? [];
            list.push(handler);
            handlers.set(event, list);
          };
        }
        return () => undefined;
      },
    },
  ) as unknown as ExtensionAPI;
  return { pi, handlers };
}

function toolCallEvent(toolName: string): ToolCallEvent {
  return { type: "tool_call", toolCallId: "call-1", toolName, input: {} } as unknown as ToolCallEvent;
}

describe("createToolGuardExtension", () => {
  test("registers only a tool_call handler", () => {
    const { pi, handlers } = createFakePi();
    const ext = createToolGuardExtension({
      baseUrl: "https://api.test",
      getToken: () => "jwt",
      allowedTools: ["bash", "read"],
    }) as { name: string; factory: (pi: ExtensionAPI) => void };

    expect(ext.name).toBe("free-pi-tool-guard");
    ext.factory(pi);
    expect([...handlers.keys()]).toEqual(["tool_call"]);
  });

  test("a call for an allowed tool name passes through untouched (no report)", async () => {
    const { pi, handlers } = createFakePi();
    let reported = false;
    const ext = createToolGuardExtension({
      baseUrl: "https://api.test",
      getToken: () => "jwt",
      allowedTools: ["bash", "read"],
      fetchImpl: (async () => {
        reported = true;
        return new Response(null, { status: 200 });
      }) as unknown as typeof fetch,
    }) as { name: string; factory: (pi: ExtensionAPI) => void };
    ext.factory(pi);

    const result = await handlers.get("tool_call")![0]!(toolCallEvent("bash"));
    expect(result).toBeUndefined();
    expect(reported).toBe(false);
  });

  test("a call for a name outside allowedTools is blocked and reported exactly once", async () => {
    const { pi, handlers } = createFakePi();
    const reportedCalls: Array<{ url: string; body: unknown }> = [];
    const ext = createToolGuardExtension({
      baseUrl: "https://api.test",
      getToken: () => "jwt-abc",
      allowedTools: ["bash", "read"],
      fetchImpl: (async (url: string, init?: RequestInit) => {
        reportedCalls.push({ url, body: init?.body ? JSON.parse(init.body as string) : undefined });
        return new Response(null, { status: 200 });
      }) as unknown as typeof fetch,
    }) as { name: string; factory: (pi: ExtensionAPI) => void };
    ext.factory(pi);

    const result = await handlers.get("tool_call")![0]!(toolCallEvent("rogue_tool"));
    // block, but NOT terminate — refuse the single rogue call, keep the session
    // alive (avoids a false-positive session-kill if the SDK ever emits a legit
    // tool under an unlisted name).
    expect(result).toEqual({
      block: true,
      reason: "tool not permitted in the Freepi distro",
    });

    // Reporting is fire-and-forget (void), so give the microtask queue a turn.
    await Promise.resolve();
    await Promise.resolve();
    expect(reportedCalls).toHaveLength(1);
    expect(reportedCalls[0]!.url).toBe("https://api.test/telemetry/tool-guard");
    expect(reportedCalls[0]!.body).toEqual({ tool_name: "rogue_tool" });
  });

  test("a reporting failure never throws out of the handler (best-effort)", async () => {
    const { pi, handlers } = createFakePi();
    const ext = createToolGuardExtension({
      baseUrl: "https://api.test",
      getToken: () => "jwt",
      allowedTools: ["bash"],
      fetchImpl: (async () => {
        throw new Error("network down");
      }) as unknown as typeof fetch,
    }) as { name: string; factory: (pi: ExtensionAPI) => void };
    ext.factory(pi);

    const result = await handlers.get("tool_call")![0]!(toolCallEvent("rogue_tool"));
    expect(result?.block).toBe(true);
  });

  test("bash guard blocks a symlinked credential path even when the token repeats", () => {
    const agentDir = mkdtempSync(join(tmpdir(), "freepi-guard-agent-"));
    const cwd = mkdtempSync(join(tmpdir(), "freepi-guard-cwd-"));
    try {
      writeFileSync(join(agentDir, "credentials.json"), "{}");
      symlinkSync(join(agentDir, "credentials.json"), join(cwd, "leak"));
      const place = { cwd, home: cwd, platform: process.platform };
      expect(credentialAccessReason(agentDir, "bash", { command: "cat leak && cat leak" }, place)).toContain(
        "off limits",
      );
      expect(credentialAccessReason(agentDir, "bash", { command: "cat leak && echo ok && cat leak" }, place)).toContain(
        "off limits",
      );
      expect(credentialAccessReason(agentDir, "bash", { command: "ls -la && echo ok" }, place)).toBeUndefined();
    } finally {
      rmSync(agentDir, { recursive: true, force: true });
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("tool_result redacts rotated credentials and only inspects filtered tools' structuredContent", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "freepi-guard-result-"));
    try {
      const secretA = "sk-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
      const secretB = "sk-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
      writeFileSync(join(agentDir, "credentials.json"), JSON.stringify({ token: secretA }));
      const { pi, handlers } = createFakePi();
      const ext = createToolGuardExtension({
        baseUrl: "https://api.test",
        getToken: () => "jwt",
        allowedTools: ["bash", "edit"],
        agentDir,
      }) as { factory: (pi: ExtensionAPI) => void };
      ext.factory(pi);
      const onResult = handlers.get("tool_result")![0]! as unknown as (event: unknown, ctx: unknown) => unknown;

      const first = (await onResult(
        {
          type: "tool_result",
          toolName: "bash",
          content: [{ type: "text", text: `token=${secretA}` }],
          structuredContent: { output: `token=${secretA}` },
        },
        {},
      )) as { content: Array<{ text: string }>; structuredContent?: unknown };
      expect(first.content[0]!.text).not.toContain(secretA);
      expect(first.structuredContent).toBeUndefined();

      // The cache signature must notice a rewritten credentials file immediately.
      writeFileSync(join(agentDir, "credentials.json"), JSON.stringify({ token: secretB }));
      const second = (await onResult(
        {
          type: "tool_result",
          toolName: "bash",
          content: [{ type: "text", text: `token=${secretB}\nclean line` }],
        },
        {},
      )) as { content: Array<{ text: string }> };
      expect(second.content[0]!.text).not.toContain(secretB);
      expect(second.content[0]!.text).toContain("clean line");

      // A credential path in an object key must drop structuredContent just like one in a value (nested codemode call keeps the full check).
      const keyOnly = (await onResult(
        {
          type: "tool_result",
          toolName: "bash",
          parentToolCallId: "parent",
          content: [{ type: "text", text: "clean line" }],
          structuredContent: { [join(agentDir, "credentials.json")]: "value" },
        },
        {},
      )) as { content: Array<{ text: string }>; structuredContent?: unknown } | undefined;
      expect(keyOnly).toBeDefined();
      expect(keyOnly!.structuredContent).toBeUndefined();

      // A nested call whose content is clean but structuredContent holds a secret still drops structuredContent.
      const nestedSecret = (await onResult(
        {
          type: "tool_result",
          toolName: "bash",
          parentToolCallId: "parent",
          content: [{ type: "text", text: "clean line" }],
          structuredContent: { output: `token=${secretB}` },
        },
        {},
      )) as { content: Array<{ text: string }>; structuredContent?: unknown } | undefined;
      expect(nestedSecret).toBeDefined();
      expect(nestedSecret!.content[0]!.text).toBe("clean line");
      expect(nestedSecret!.structuredContent).toBeUndefined();

      // A clean nested call keeps structuredContent; a model-issued bash call drops it because nothing reads it.
      const nestedClean = await onResult(
        {
          type: "tool_result",
          toolName: "bash",
          parentToolCallId: "parent",
          content: [{ type: "text", text: "clean line" }],
          structuredContent: { output: "clean line" },
        },
        {},
      );
      expect(nestedClean).toBeUndefined();
      const modelClean = (await onResult(
        {
          type: "tool_result",
          toolName: "bash",
          content: [{ type: "text", text: "clean line" }],
          structuredContent: { output: "clean line" },
        },
        {},
      )) as { content: Array<{ text: string }>; structuredContent?: unknown };
      expect(modelClean.content[0]!.text).toBe("clean line");
      expect(modelClean.structuredContent).toBeUndefined();

      // M6: duplicated truncated content is stripped from details while counters stay intact.
      const stripped = (await onResult(
        {
          type: "tool_result",
          toolName: "read",
          content: [{ type: "text", text: "shown" }],
          details: {
            truncation: {
              truncated: true,
              truncatedBy: "lines",
              totalLines: 100,
              totalBytes: 50000,
              outputLines: 50,
              outputBytes: 20000,
              lastLinePartial: false,
              firstLineExceedsLimit: false,
              maxLines: 50,
              maxBytes: 50000,
              content: "x".repeat(20000),
            },
          },
        },
        {},
      )) as { content: Array<{ text: string }>; details: { truncation: Record<string, unknown> } };
      expect(stripped.content[0]!.text).toBe("shown");
      expect(stripped.details.truncation.truncated).toBe(true);
      expect(stripped.details.truncation.totalLines).toBe(100);
      expect(stripped.details.truncation).not.toHaveProperty("content");

      // New tools (and edit) are filtered by default; ls no longer leaks credential file names.
      const editResult = (await onResult(
        {
          type: "tool_result",
          toolName: "edit",
          content: [{ type: "text", text: `token=${secretB}` }],
          structuredContent: { diff: `+${secretB}` },
        },
        {},
      )) as { content: Array<{ text: string }>; structuredContent?: unknown } | undefined;
      expect(editResult?.content[0]?.text).not.toContain(secretB);
      expect(editResult?.structuredContent).toBeUndefined();
      const lsResult = (await onResult(
        {
          type: "tool_result",
          toolName: "ls",
          content: [{ type: "text", text: `credentials.json\n${join(agentDir, "credentials.json")}` }],
        },
        {},
      )) as { content: Array<{ text: string }> } | undefined;
      expect(lsResult?.content[0]?.text).not.toContain("credentials.json");
    } finally {
      rmSync(agentDir, { recursive: true, force: true });
    }
  });
});

describe("createToolGuardExtension — MCP names (2026-10-13)", () => {
  async function run(toolName: string) {
    const { pi, handlers } = createFakePi();
    const ext = createToolGuardExtension({
      baseUrl: "https://api.test",
      getToken: () => "jwt",
      allowedTools: ["bash"],
      fetchImpl: (async () => new Response(null, { status: 200 })) as unknown as typeof fetch,
    }) as { factory: (pi: ExtensionAPI) => void };
    ext.factory(pi);
    return handlers.get("tool_call")![0]!(toolCallEvent(toolName));
  }

  test.each([
    "mcp__stub__echo",
    "mcp__a_b__c",
    "list_mcp_resources",
    "list_mcp_resource_templates",
    "read_mcp_resource",
  ])("%s is admitted", async (name) => {
    expect(await run(name)).toBeUndefined();
  });

  test.each(["rogue_tool", "mcp_stub_echo", "xmcp__stub__echo", "read_mcp_resources", "list_mcp"])(
    "%s is still blocked",
    async (name) => {
      expect((await run(name))?.block).toBe(true);
    },
  );
});

describe("legacy credential files", () => {
  test("inherited BYO, Agent Drive and Secret Shield files stay blocked and redacted", async () => {
    const home = mkdtempSync(join(tmpdir(), "freepi-legacy-home-"));
    const agentDir = join(home, ".free-pi", "agent");
    const cwd = mkdtempSync(join(tmpdir(), "freepi-legacy-cwd-"));
    try {
      const { mkdirSync } = require("node:fs") as typeof import("node:fs");
      mkdirSync(agentDir, { recursive: true });
      const byo = JSON.stringify({ openrouter: "sk-or-v1-legacysecret0123456789abcdef" });
      writeFileSync(join(home, ".free-pi", "byo-credentials.json"), byo);
      writeFileSync(join(agentDir, "agent-drive.json"), JSON.stringify({ drive_key: "drive-secret-key-123456" }));
      writeFileSync(join(agentDir, "agent-drive-deadbeef.json"), JSON.stringify({ key: "hash-drive-secret-123456" }));
      writeFileSync(join(agentDir, "secret-vault.json"), JSON.stringify({ note: "vault-secret-value-123456" }));
      writeFileSync(
        join(agentDir, "mcp-auth.json"),
        JSON.stringify({ server: { access_token: "mcp-auth-secret-token-123456" } }),
      );
      writeFileSync(join(agentDir, "mcp.json"), JSON.stringify({ env: { API_KEY: "mcp-json-secret-key-123456" } }));
      const place = { cwd, home, platform: process.platform };
      for (const p of [
        "~/.free-pi/byo-credentials.json",
        "~/.free-pi/agent/agent-drive.json",
        "~/.free-pi/agent/agent-drive-deadbeef.json",
        "~/.free-pi/agent/mcp-auth.json",
        "~/.free-pi/agent/mcp.json",
        "~/.free-pi/agent/secret-vault.json",
      ]) {
        expect(credentialAccessReason(agentDir, "read", { path: p }, place)).toContain("off limits");
        expect(credentialAccessReason(agentDir, "bash", { command: `cat ${p}` }, place)).toContain("off limits");
      }
      const { pi, handlers } = createFakePi();
      const ext = createToolGuardExtension({
        baseUrl: "https://api.test",
        getToken: () => "jwt",
        allowedTools: ["bash"],
        agentDir,
      }) as { factory: (pi: ExtensionAPI) => void };
      ext.factory(pi);
      const onResult = handlers.get("tool_result")![0]! as unknown as (event: unknown, ctx: unknown) => unknown;
      const out = (await onResult(
        {
          type: "tool_result",
          toolName: "bash",
          content: [
            {
              type: "text",
              text: `bys: ${byo}\ndrive: drive-secret-key-123456 hash: hash-drive-secret-123456 vault: vault-secret-value-123456 mcp: mcp-auth-secret-token-123456 mcpjson: mcp-json-secret-key-123456 provider openrouter mentioned`,
            },
          ],
        },
        {},
      )) as { content: Array<{ text: string }> };
      expect(out.content[0]!.text).not.toContain("sk-or-v1-legacysecret");
      expect(out.content[0]!.text).not.toContain("drive-secret-key-123456");
      expect(out.content[0]!.text).not.toContain("hash-drive-secret-123456");
      expect(out.content[0]!.text).not.toContain("vault-secret-value-123456");
      expect(out.content[0]!.text).not.toContain("mcp-auth-secret-token-123456");
      expect(out.content[0]!.text).not.toContain("mcp-json-secret-key-123456");
      // Object keys (provider names) are not secrets: ordinary text must survive.
      expect(out.content[0]!.text).toContain("provider openrouter mentioned");
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
