import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
  installSessionResilience,
  patchAgentSessionBoundaryPrototype,
  patchProjectionMemoPrototype,
} from "../src/session-resilience";

const tempDirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

describe("M4 lazy boundary context", () => {
  test("builds the expensive context only on first read when there are no drafts", () => {
    let calls = 0;
    const proto: { _buildBoundaryContext?: (drafts: unknown[], boundary: string) => Record<string, unknown> } = {
      _buildBoundaryContext(drafts) {
        calls++;
        return {
          contextEntries: [{ draft: drafts.length }],
          contextMessages: [{ role: "user" }],
          llmMessages: [{ role: "user" }],
          pendingMessages: [],
          canContinue: true,
        };
      },
    };
    patchAgentSessionBoundaryPrototype(proto);
    const lazy = proto._buildBoundaryContext!([], "turn_end");
    expect(calls).toBe(0);
    expect(Object.keys(lazy)).toEqual([
      "contextEntries",
      "contextMessages",
      "llmMessages",
      "pendingMessages",
      "canContinue",
    ]);
    expect(lazy.contextEntries).toEqual([{ draft: 0 }]);
    expect(calls).toBe(1);
    expect(lazy.canContinue).toBe(true);
    expect(calls).toBe(1);
    const immediate = proto._buildBoundaryContext!([{ type: "context_edit" }], "turn_end");
    expect(immediate.contextEntries).toEqual([{ draft: 1 }]);
    expect(calls).toBe(2);
  });
});

describe("M4 memoized session projection", () => {
  test("reuses a projection per leaf/count/array and returns fresh arrays", () => {
    let calls = 0;
    const proto: { buildSessionProjection?: () => Record<string, unknown> } = {
      buildSessionProjection() {
        calls++;
        return {
          entries: [{ n: calls }],
          messages: [{ role: "user", n: calls }],
          thinkingLevel: "off",
          model: null,
        };
      },
    };
    patchProjectionMemoPrototype(proto);
    const sm = { fileEntries: [{}], leafId: "a" };
    const first = proto.buildSessionProjection!.call(sm) as {
      entries: unknown[];
      messages: unknown[];
    };
    expect(calls).toBe(1);
    first.entries.push({ mutated: true });
    first.messages.length = 0;
    const second = proto.buildSessionProjection!.call(sm) as {
      entries: unknown[];
      messages: unknown[];
      thinkingLevel: string;
    };
    expect(calls).toBe(1);
    expect(second.entries).toHaveLength(1);
    expect(second.messages).toHaveLength(1);
    expect(second.thinkingLevel).toBe("off");
    expect(second).not.toBe(first);
    sm.leafId = "b";
    proto.buildSessionProjection!.call(sm);
    expect(calls).toBe(2);
    sm.fileEntries.push({});
    proto.buildSessionProjection!.call(sm);
    expect(calls).toBe(3);
    sm.fileEntries = [...sm.fileEntries];
    proto.buildSessionProjection!.call(sm);
    expect(calls).toBe(4);
  });
});

describe("M1 lazy compacted history", () => {
  installSessionResilience();

  test("compacted messages reload content and details from the transcript file on demand", () => {
    const cwd = tempDir("freepi-mem-cwd-");
    const sessionDir = join(tempDir("freepi-mem-root-"), "sessions");
    const sm = SessionManager.create(cwd, sessionDir);
    const file = sm.getSessionFile()!;
    sm.appendMessage({ role: "user", content: "old user content ".repeat(20), timestamp: 1 } as never);
    sm.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "old assistant content ".repeat(100) }],
      timestamp: 2,
    } as never);
    sm.appendMessage({
      role: "toolResult",
      toolCallId: "t1",
      content: [{ type: "text", text: "shown" }],
      details: { payload: "old details ".repeat(50) },
      timestamp: 3,
    } as never);
    const keptId = sm.appendMessage({ role: "user", content: "kept message", timestamp: 4 } as never);
    const entries = sm.getEntries() as Array<{
      type: string;
      id: string;
      message?: Record<string, unknown> & { content?: unknown; details?: Record<string, unknown> };
    }>;
    const oldUserEntry = entries.find((e) => e.message?.content === "old user content ".repeat(20))!;
    const oldAssistantEntry = entries.find((e) => e.type === "message" && e.message?.role === "assistant")!;
    const oldDetailsEntry = entries.find((e) => e.message?.role === "toolResult")!;
    expect(oldUserEntry).toBeDefined();
    expect(oldAssistantEntry).toBeDefined();
    expect(oldDetailsEntry).toBeDefined();

    sm.appendCompaction("summary of old work", keptId, 1000, undefined, false);

    const userContent = Object.getOwnPropertyDescriptor(oldUserEntry.message!, "content");
    const assistantContent = Object.getOwnPropertyDescriptor(oldAssistantEntry.message!, "content");
    const toolDetails = Object.getOwnPropertyDescriptor(oldDetailsEntry.message!, "details");
    expect(typeof userContent?.get).toBe("function");
    expect(typeof assistantContent?.get).toBe("function");
    expect(typeof toolDetails?.get).toBe("function");
    expect(oldUserEntry.message!.content).toBe("old user content ".repeat(20));
    expect((oldAssistantEntry.message!.content as Array<{ text: string }>)[0]!.text).toContain("old assistant content");
    expect(oldDetailsEntry.message!.details?.payload).toBe("old details ".repeat(50));

    // The compacted entries are no longer part of the model context, but the summary is.
    const projection = sm.buildSessionProjection();
    expect(JSON.stringify(projection.messages)).not.toContain("old user content");
    expect(JSON.stringify(projection.messages)).toContain("summary of old work");
    expect(JSON.stringify(projection.messages)).toContain("kept message");

    // Even if the transcript file is deleted mid-session, the open descriptor keeps old content readable,
    // and the resilience rewrite recreates the file with the lazy content materialized.
    rmSync(sessionDir, { recursive: true, force: true });
    expect(oldUserEntry.message!.content).toBe("old user content ".repeat(20));
    sm.appendMessage({ role: "user", content: "after delete", timestamp: 5 } as never);
    expect(existsSync(file)).toBe(true);
    const raw = readFileSync(file, "utf8");
    expect(raw).toContain("old user content");
    expect(raw).toContain("old assistant content");
    expect(raw).toContain("old details");
    const reopened = SessionManager.open(file, sessionDir);
    expect(reopened.getEntries().length).toBe(sm.getEntries().length);
    expect(JSON.stringify(reopened.getEntries())).toContain("old user content");
  });

  test("M2b: open loads pre-compaction messages as lazy stubs and hydrates whatever is read", () => {
    const cwd = tempDir("freepi-lazy-cwd-");
    const sessionDir = join(tempDir("freepi-lazy-root-"), "sessions");
    const sm = SessionManager.create(cwd, sessionDir);
    const file = sm.getSessionFile()!;
    const oldUserId = sm.appendMessage({
      role: "user",
      content: [{ type: "text", text: `old prompt \u2026 ${"x".repeat(5000)}` }],
      timestamp: 1,
    } as never);
    const oldToolId = sm.appendMessage({
      role: "toolResult",
      toolCallId: "tc-old",
      content: [{ type: "text", text: "old result".repeat(1000) }],
      details: { nested: { value: "d".repeat(4000) } },
      timestamp: 2,
    } as never);
    const keptId = sm.appendMessage({ role: "user", content: "kept lazy message", timestamp: 3 } as never);
    sm.appendCompaction("summary", keptId, 1234, undefined, false);
    const afterId = sm.appendMessage({ role: "user", content: "after compaction", timestamp: 4 } as never);

    const opened = SessionManager.open(file, sessionDir);
    const entries = opened.getEntries() as Array<{
      id: string;
      type: string;
      message?: Record<string, unknown> & { content?: unknown; details?: Record<string, unknown> };
    }>;
    const byId = new Map(entries.map((e) => [e.id, e]));
    const oldUser = byId.get(oldUserId)!;
    const oldTool = byId.get(oldToolId)!;
    const kept = byId.get(keptId)!;
    const after = byId.get(afterId)!;
    expect(typeof Object.getOwnPropertyDescriptor(oldUser.message!, "content")?.get).toBe("function");
    expect(typeof Object.getOwnPropertyDescriptor(oldTool.message!, "content")?.get).toBe("function");
    expect(typeof Object.getOwnPropertyDescriptor(oldTool.message!, "details")?.get).toBe("function");
    // Pre-compaction kept messages are also lazy until read, then cache their value.
    expect(typeof Object.getOwnPropertyDescriptor(kept.message!, "content")?.get).toBe("function");
    expect(kept.message!.content).toBe("kept lazy message");
    expect(kept.message!.content).toBe("kept lazy message");
    // Entries appended after the last compaction are parsed normally.
    expect(Object.getOwnPropertyDescriptor(after.message!, "content")?.get).toBeUndefined();
    expect(after.message!.content).toBe("after compaction");

    expect((oldUser.message!.content as Array<{ text: string }>)[0]!.text).toContain("old prompt");
    expect(oldTool.message!.details?.nested).toEqual({ value: "d".repeat(4000) });

    const projection = opened.buildSessionProjection();
    expect(JSON.stringify(projection.messages)).toContain("summary");
    expect(JSON.stringify(projection.messages)).toContain("kept lazy message");
    expect(JSON.stringify(projection.messages)).not.toContain("old prompt");

    // Branching back to a lazy old entry materializes its content on demand.
    opened.branch(oldUserId);
    expect(JSON.stringify(opened.buildSessionProjection().messages)).toContain("old prompt");
    // A fork/rewrite path serializes lazy entries correctly.
    const roundTrip = JSON.stringify(opened.getEntries());
    expect(roundTrip).toContain("old result");
    expect(roundTrip).toContain("d".repeat(4000));
  });
});
