import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

describe("M4 incremental projection fast path", () => {
  test("reuses the previous projection when message entries are appended on the active leaf", () => {
    let fullCalls = 0;
    const proto: { buildSessionProjection?: () => Record<string, unknown> } = {
      buildSessionProjection() {
        fullCalls++;
        return {
          entries: [{ sourceEntry: { id: "seed" }, messages: [] }],
          messages: [],
          thinkingLevel: "high",
          model: null,
        };
      },
    };
    patchProjectionMemoPrototype(proto);
    type FakeEntry = {
      type: string;
      id: string;
      parentId: string | null;
      message?: Record<string, unknown>;
      thinkingLevel?: string;
    };
    const sm: { fileEntries: FakeEntry[]; leafId: string } = {
      fileEntries: [{ type: "message", id: "u1", parentId: "seed", message: { role: "user", content: "hi" } }],
      leafId: "u1",
    };
    const first = proto.buildSessionProjection!.call(sm) as {
      entries: unknown[];
      messages: Array<{ role: string; content: unknown }>;
      model: unknown;
      thinkingLevel: unknown;
    };
    expect(fullCalls).toBe(1);
    sm.fileEntries.push({
      type: "message",
      id: "a1",
      parentId: "u1",
      message: { role: "assistant", content: "yo", provider: "free-pi", model: "particle" },
    });
    sm.leafId = "a1";
    const second = proto.buildSessionProjection!.call(sm) as typeof first;
    expect(fullCalls).toBe(1);
    expect(second.messages).toHaveLength(first.messages.length + 1);
    expect(second.messages[second.messages.length - 1]!.content).toBe("yo");
    expect(second.model).toEqual({ provider: "free-pi", modelId: "particle" });
    expect(second.entries).toHaveLength(first.entries.length + 1);
    expect(second.thinkingLevel).toBe("high");
    // A non-message entry falls back to the full projection.
    sm.fileEntries.push({ type: "thinking_level_change", id: "t1", parentId: "a1", thinkingLevel: "off" });
    sm.leafId = "t1";
    proto.buildSessionProjection!.call(sm);
    expect(fullCalls).toBe(2);
  });

  test("matches the full projection after appends (messages, model, thinking level)", () => {
    const cwd = tempDir("freepi-inc-cwd-");
    const sessionDir = join(tempDir("freepi-inc-root-"), "sessions");
    const sm = SessionManager.create(cwd, sessionDir);
    sm.appendModelChange("free-pi", "particle");
    sm.appendThinkingLevelChange("high");
    const p1 = sm.buildSessionProjection();
    for (let i = 0; i < 5; i++) {
      sm.appendMessage({ role: "user", content: `q${i}`, timestamp: i } as never);
      sm.appendMessage({
        role: "assistant",
        content: [{ type: "text", text: `a${i}` }],
        provider: "free-pi",
        model: `model-${i}`,
        timestamp: i,
      } as never);
    }
    patchProjectionMemoPrototype(SessionManager.prototype);
    const p2 = sm.buildSessionProjection();
    expect(p2.messages.length).toBe(p1.messages.length + 10);
    expect((p2.messages[p2.messages.length - 1] as { content: unknown[] }).content).toEqual([
      { type: "text", text: "a4" },
    ]);
    expect(p2.model).toEqual({ provider: "free-pi", modelId: "model-4" });
    expect(p2.thinkingLevel).toBe("high");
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

  test("sidecar index skips full-file scanning on resume and is updated on append/rewrite", () => {
    const cwd = tempDir("freepi-sidecar-cwd-");
    const sessionDir = join(tempDir("freepi-sidecar-root-"), "sessions");
    const sm = SessionManager.create(cwd, sessionDir);
    const file = sm.getSessionFile()!;
    const oldId = sm.appendMessage({
      role: "user",
      content: [{ type: "text", text: `old sidecar ${"x".repeat(4000)}` }],
      timestamp: 1,
    } as never);
    const keptId = sm.appendMessage({ role: "user", content: "kept sidecar", timestamp: 2 } as never);
    sm.appendCompaction("sidecar summary", keptId, 500, undefined, false);
    const afterId = sm.appendMessage({ role: "user", content: "after compaction", timestamp: 3 } as never);
    const idxFile = `${file}.idx`;
    expect(existsSync(idxFile)).toBe(true);

    const opened = SessionManager.open(file, sessionDir);
    const entries = opened.getEntries() as Array<{
      id: string;
      type: string;
      message?: Record<string, unknown> & { content?: unknown };
    }>;
    const byId = new Map(entries.map((e) => [e.id, e]));
    const oldEntry = byId.get(oldId)!;
    expect(typeof Object.getOwnPropertyDescriptor(oldEntry.message!, "content")?.get).toBe("function");
    expect(JSON.stringify(oldEntry.message!.content)).toContain("old sidecar");
    const afterEntry = byId.get(afterId)!;
    expect(Object.getOwnPropertyDescriptor(afterEntry.message!, "content")?.get).toBeUndefined();
    expect(afterEntry.message!.content).toBe("after compaction");

    // Appending through the resumed session updates the sidecar incrementally.
    const newId = opened.appendMessage({ role: "user", content: "appended after resume", timestamp: 4 } as never);
    const reopened = SessionManager.open(file, sessionDir);
    const reopenedEntries = reopened.getEntries() as Array<{
      id: string;
      message?: Record<string, unknown> & { content?: unknown };
    }>;
    expect(reopenedEntries.some((e) => e.id === newId)).toBe(true);
    expect(reopenedEntries.find((e) => e.id === newId)!.message!.content).toBe("appended after resume");

    // A tampered sidecar record fails its chained checksum and falls back to the transcript on disk.
    const idxBefore = readFileSync(idxFile, "utf8");
    const tampered = idxBefore.replace("sidecar summary", "sidecar Xummary");
    expect(tampered).not.toBe(idxBefore);
    writeFileSync(idxFile, tampered);
    const fromTampered = SessionManager.open(file, sessionDir);
    const tamperedText = JSON.stringify(fromTampered.getEntries());
    expect(tamperedText).toContain("old sidecar");
    expect(tamperedText).not.toContain("sidecar Xummary");
    expect(tamperedText).toContain("sidecar summary");

    // A stale/corrupt sidecar falls back to the normal loader and rebuilds.
    writeFileSync(idxFile, "GARBAGE\n");
    const fromFallback = SessionManager.open(file, sessionDir);
    expect(fromFallback.getEntries().length).toBeGreaterThanOrEqual(entries.length + 1);
    const rebuilt = readFileSync(idxFile, "utf8");
    expect(rebuilt.startsWith("FPIIDX1")).toBe(true);
    expect(JSON.stringify(SessionManager.open(file, sessionDir).getEntries())).toContain("old sidecar");

    // Branch rewrite invalidates the sidecar.
    opened.branch(keptId);
    opened.appendMessage({ role: "user", content: "branch message", timestamp: 5 } as never);
    expect(JSON.stringify(SessionManager.open(file, sessionDir).getEntries())).toContain("branch message");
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

  test("M2b cooperative async open yields while loading and matches the sync loader", async () => {
    const cwd = tempDir("freepi-async-cwd-");
    const sessionDir = join(tempDir("freepi-async-root-"), "sessions");
    const sm = SessionManager.create(cwd, sessionDir);
    const file = sm.getSessionFile()!;
    let keptId = "";
    for (let i = 0; i < 160; i++) {
      keptId = sm.appendMessage({
        role: i % 2 === 0 ? "user" : "assistant",
        content: [{ type: "text", text: `message ${i} \u2026 ${i === 80 ? "\ud83d\ude80" : "x".repeat(80)}` }],
        timestamp: i,
      } as never);
    }
    sm.appendCompaction("async summary", keptId, 999, undefined, false);
    sm.appendMessage({ role: "user", content: "after async compaction", timestamp: 999 } as never);

    const syncOpened = SessionManager.open(file, sessionDir);
    type AsyncOpen = (
      path: string,
      dir?: string,
      cwdOverride?: string,
      opts?: { yieldEvery?: number },
    ) => Promise<SessionManager>;
    const freePiOpenAsync = (SessionManager as unknown as { freePiOpenAsync?: AsyncOpen }).freePiOpenAsync;
    expect(typeof freePiOpenAsync).toBe("function");
    // Force the scanning path (the sidecar fast path intentionally does not yield).
    rmSync(`${file}.idx`, { force: true });
    let ticks = 0;
    const timer = setInterval(() => {
      ticks++;
    }, 0);
    try {
      const asyncOpened = await freePiOpenAsync!(file, sessionDir, undefined, { yieldEvery: 8 });
      expect(ticks).toBeGreaterThan(0);
      expect(JSON.stringify(asyncOpened.buildSessionContext().messages)).toBe(
        JSON.stringify(syncOpened.buildSessionContext().messages),
      );
      const asyncEntries = asyncOpened.getEntries() as Array<{
        id: string;
        message?: Record<string, unknown>;
      }>;
      const oldEntry = asyncEntries.find((e) => e.id === keptId)!;
      expect(typeof Object.getOwnPropertyDescriptor(oldEntry.message!, "content")?.get).toBe("function");
      const lastEntry = asyncEntries[asyncEntries.length - 1]!;
      expect(Object.getOwnPropertyDescriptor(lastEntry.message!, "content")?.get).toBeUndefined();
      expect(lastEntry.message!.content).toBe("after async compaction");
      // The scan path rebuilds the sidecar, and the next async open uses it directly.
      expect(existsSync(`${file}.idx`)).toBe(true);
      const fromSidecar = await freePiOpenAsync!(file, sessionDir, undefined, { yieldEvery: 8 });
      expect(JSON.stringify(fromSidecar.buildSessionContext().messages)).toBe(
        JSON.stringify(syncOpened.buildSessionContext().messages),
      );
    } finally {
      clearInterval(timer);
    }
  });

  test("compaction after transcript recreation reads the new inode, not a stale fd", () => {
    const cwd = tempDir("freepi-stale-cwd-");
    const sessionDir = join(tempDir("freepi-stale-root-"), "sessions");
    const sm = SessionManager.create(cwd, sessionDir);
    const file = sm.getSessionFile()!;
    sm.appendMessage({ role: "user", content: `old ${"x".repeat(4000)}`, timestamp: 1 } as never);
    const keptId = sm.appendMessage({ role: "user", content: "kept", timestamp: 2 } as never);
    sm.appendCompaction("summary", keptId, 100, undefined, false);
    // Delete the transcript mid-session; the next append recreates it on a new inode.
    rmSync(sessionDir, { recursive: true, force: true });
    const aId = sm.appendMessage({
      role: "user",
      content: `after delete A ${"y".repeat(6000)}`,
      timestamp: 3,
    } as never);
    const bId = sm.appendMessage({ role: "user", content: "after delete B", timestamp: 4 } as never);
    expect(existsSync(file)).toBe(true);
    // A second compaction must release the newly appended messages from the new file.
    sm.appendCompaction("summary 2", bId, 200, undefined, false);
    const entries = sm.getEntries() as Array<{
      id: string;
      message?: Record<string, unknown> & { content?: unknown };
    }>;
    const a = entries.find((e) => e.id === aId)!;
    expect(String(a.message!.content)).toContain("after delete A yyyy");
    // Delete again and append: the rewrite must keep the materialized content.
    rmSync(sessionDir, { recursive: true, force: true });
    sm.appendMessage({ role: "user", content: "final", timestamp: 5 } as never);
    const raw = readFileSync(file, "utf8");
    expect(raw).toContain("after delete A yyyy");
    expect(raw).toContain("old xxxx");
  });
});
