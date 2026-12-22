// Mid-session transcript & clone resilience for pi-coding-agent:
//  - #2683: When a session's transcript file or directory is deleted mid-session,
//    recreate the directory and rewrite the in-memory transcript cleanly so
//    resuming keeps working; if disk writes still fail, emit a single
//    non-repeating warning and keep the conversation running in memory.
//  - #2499: ExtensionRunner.emitContext() deep-clones the entire message
//    transcript via structuredClone() on every request/retry even when no
//    extension handles "context" or "context_with_system", which can OOM with
//    DataCloneError on large sessions after a 503. Skip cloning when no
//    context handlers are registered, and catch clone/memory errors
//    gracefully when handlers are present so the session stays resumable.

import { closeSync, existsSync, mkdirSync, openSync, readSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { AgentSession, ExtensionRunner, SessionManager } from "@earendil-works/pi-coding-agent";

const SESSION_MANAGER_PATCHED = Symbol.for("free-pi.session-manager-resilience");
const EXTENSION_RUNNER_PATCHED = Symbol.for("free-pi.extension-runner-resilience");
const BOUNDARY_PATCHED = Symbol.for("free-pi.agent-session-boundary-lazy");
const PROJECTION_PATCHED = Symbol.for("free-pi.session-manager-projection-memo");
const MEMORY_PATCHED = Symbol.for("free-pi.session-manager-memory-release");
const LAZY_ENTRIES = new WeakSet<object>();

type NoticeSink = (message: string) => void;

export interface SessionResilienceState {
  setNoticeSink(sink: NoticeSink | undefined): void;
  notifyOnce(key: string, message: string): void;
  reset(): void;
}

export function createResilienceNotifier(): SessionResilienceState {
  let sink: NoticeSink | undefined;
  const shown = new Set<string>();
  const pending: string[] = [];

  return {
    setNoticeSink(next) {
      sink = next;
      if (sink && pending.length > 0) {
        const queued = pending.splice(0);
        for (const msg of queued) sink(msg);
      }
    },
    notifyOnce(key, message) {
      if (shown.has(key)) return;
      shown.add(key);
      if (sink) sink(message);
      else pending.push(message);
    },
    reset() {
      shown.clear();
      pending.length = 0;
    },
  };
}

const defaultNotifier = createResilienceNotifier();

function errorCode(err: unknown): string | undefined {
  return typeof err === "object" &&
    err !== null &&
    "code" in err &&
    typeof (err as { code?: unknown }).code === "string"
    ? (err as { code: string }).code
    : undefined;
}

function errorLabel(err: unknown): string {
  const code = errorCode(err);
  if (code) return code;
  if (err instanceof Error && err.message) return err.message.slice(0, 120);
  return "write error";
}

export function isCloneOrMemoryError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const name =
    "name" in err && typeof (err as { name?: unknown }).name === "string" ? (err as { name: string }).name : "";
  const code = errorCode(err) ?? "";
  const message =
    "message" in err && typeof (err as { message?: unknown }).message === "string"
      ? (err as { message: string }).message
      : "";
  if (name === "DataCloneError" || code === "ERR_OUT_OF_MEMORY") return true;
  if (err instanceof RangeError && /stack|allocation|memory|size|length|clone/i.test(message)) return true;
  return /cannot be cloned|data clone|out of memory|allocation failed|invalid array length|invalid string length/i.test(
    message,
  );
}

export interface SessionManagerLike {
  persist?: boolean;
  sessionFile?: string;
  sessionId?: string;
  flushed?: boolean;
  fileEntries?: unknown[];
  _hasConversation?: () => boolean;
  _persist(entry: unknown): void;
  _rewriteFile(): void;
}

function writeEntriesAtomicallyTo(sessionFile: string, entries: unknown[]): void {
  mkdirSync(dirname(sessionFile), { recursive: true });
  const fd = openSync(sessionFile, "w");
  try {
    for (const entry of entries) {
      writeFileSync(fd, `${JSON.stringify(entry)}\n`);
    }
  } finally {
    closeSync(fd);
  }
}

function noticeKeyFor(sm: SessionManagerLike): string {
  return `persist:${sm.sessionId ?? ""}:${sm.sessionFile ?? ""}`;
}

export function patchSessionManagerPrototype(
  proto: object,
  notifier: Pick<SessionResilienceState, "notifyOnce"> = defaultNotifier,
): void {
  const p = proto as Record<symbol, boolean> & SessionManagerLike;
  patchSessionManagerMemoryRelease(proto);
  if (p[SESSION_MANAGER_PATCHED]) return;
  if (typeof p._persist !== "function" || typeof p._rewriteFile !== "function") return;
  p[SESSION_MANAGER_PATCHED] = true;

  const origPersist = p._persist;
  const origRewrite = p._rewriteFile;

  const notifyPersistFailure = (sm: SessionManagerLike, err: unknown) => {
    notifier.notifyOnce(
      noticeKeyFor(sm),
      `Could not save the session transcript to disk (${errorLabel(err)}). Continuing in memory for this session.`,
    );
  };

  p._rewriteFile = function (this: SessionManagerLike) {
    if (!this.persist || !this.sessionFile) return;
    try {
      mkdirSync(dirname(this.sessionFile), { recursive: true });
      origRewrite.call(this);
    } catch (err) {
      notifyPersistFailure(this, err);
    }
  };

  p._persist = function (this: SessionManagerLike, entry: unknown) {
    if (!this.persist || !this.sessionFile) return;
    const file = this.sessionFile;
    const entries = Array.isArray(this.fileEntries) && this.fileEntries.length > 0 ? this.fileEntries : [entry];

    try {
      if (!this.flushed) {
        if (typeof this._hasConversation === "function" && !this._hasConversation()) return;
        mkdirSync(dirname(file), { recursive: true });
        if (existsSync(file)) {
          // If an empty placeholder file exists before first flush, populate it cleanly rather than failing on O_EXCL ("wx").
          const size = statSync(file).size;
          if (size === 0) {
            writeEntriesAtomicallyTo(file, entries);
            this.flushed = true;
            return;
          }
        }
        origPersist.call(this, entry);
        return;
      }

      if (!existsSync(file)) {
        // Transcript file or directory was removed mid-session: recreate directory and full header+history cleanly.
        writeEntriesAtomicallyTo(file, entries);
        return;
      }

      origPersist.call(this, entry);
    } catch (err) {
      const code = errorCode(err);
      const canOverwriteEmpty =
        code === "EEXIST" &&
        !this.flushed &&
        (() => {
          try {
            return statSync(file).size === 0;
          } catch {
            return false;
          }
        })();
      if (code === "ENOENT" || canOverwriteEmpty) {
        try {
          writeEntriesAtomicallyTo(file, entries);
          this.flushed = true;
          return;
        } catch (recoveryErr) {
          notifyPersistFailure(this, recoveryErr);
          return;
        }
      }
      notifyPersistFailure(this, err);
    }
  };
}

export interface ExtensionRunnerLike {
  hasHandlers?: (eventType: string) => boolean;
  emitContext(messages: unknown[]): Promise<unknown[]>;
}

export function patchExtensionRunnerPrototype(
  proto: object,
  notifier: Pick<SessionResilienceState, "notifyOnce"> = defaultNotifier,
): void {
  const p = proto as Record<symbol, boolean> & ExtensionRunnerLike;
  if (p[EXTENSION_RUNNER_PATCHED]) return;
  if (typeof p.emitContext !== "function") return;
  p[EXTENSION_RUNNER_PATCHED] = true;

  const origEmitContext = p.emitContext;

  p.emitContext = async function (this: ExtensionRunnerLike, messages: unknown[]): Promise<unknown[]> {
    // pi's emitContext() unconditionally runs structuredClone(messages) even when no extension subscribes to
    // "context" or "context_with_system". Skipping the clone on large transcripts prevents OOM DataCloneErrors.
    if (
      typeof this.hasHandlers === "function" &&
      !this.hasHandlers("context") &&
      !this.hasHandlers("context_with_system")
    ) {
      return messages;
    }
    try {
      return await origEmitContext.call(this, messages);
    } catch (err) {
      if (!isCloneOrMemoryError(err)) throw err;
      notifier.notifyOnce(
        "context-clone-oom",
        "Session transcript is too large to clone for extensions; skipping extension context transform so this session can continue. Consider /compact or /new.",
      );
      return messages;
    }
  };
}

// M4 = H4: turn_end/agent_before_settle boundary contexts are built once per
// handler with no drafts, but none of free-pi's extensions read them. Build
// lazily on first field read and memoize buildSessionProjection per leaf/count.
const BOUNDARY_KEYS = ["contextEntries", "contextMessages", "llmMessages", "pendingMessages", "canContinue"] as const;

export function patchAgentSessionBoundaryPrototype(proto: object): void {
  const p = proto as Record<symbol, boolean> & {
    _buildBoundaryContext?: (this: unknown, drafts: unknown[], boundary: string) => unknown;
  };
  if (p[BOUNDARY_PATCHED] || typeof p._buildBoundaryContext !== "function") return;
  p[BOUNDARY_PATCHED] = true;
  const original = p._buildBoundaryContext;
  p._buildBoundaryContext = function (this: unknown, drafts: unknown[], boundary: string) {
    if (!Array.isArray(drafts) || drafts.length > 0) return original.call(this, drafts, boundary);
    let computed: Record<string, unknown> | undefined;
    const get = () => {
      if (!computed) computed = original.call(this, drafts, boundary) as Record<string, unknown>;
      return computed;
    };
    const lazy: Record<string, unknown> = {};
    for (const key of BOUNDARY_KEYS) {
      Object.defineProperty(lazy, key, {
        enumerable: true,
        configurable: true,
        get: () => get()[key],
      });
    }
    return lazy;
  };
}

type Projection = { entries?: unknown[]; messages?: unknown[]; [key: string]: unknown };
const projectionMemo = new WeakMap<
  object,
  { leafId: unknown; count: number; entriesRef: unknown; projection: Projection }
>();

function cloneProjection(projection: Projection): Projection {
  const copy: Projection = { ...projection };
  if (Array.isArray(projection.entries)) copy.entries = projection.entries.slice();
  if (Array.isArray(projection.messages)) copy.messages = projection.messages.slice();
  return copy;
}

export function patchProjectionMemoPrototype(proto: object): void {
  const p = proto as Record<symbol, boolean> & {
    buildSessionProjection?: (this: { leafId?: unknown; fileEntries?: unknown }) => Projection;
  };
  if (p[PROJECTION_PATCHED] || typeof p.buildSessionProjection !== "function") return;
  p[PROJECTION_PATCHED] = true;
  const original = p.buildSessionProjection;
  p.buildSessionProjection = function (this: { leafId?: unknown; fileEntries?: unknown }) {
    const entriesRef = this?.fileEntries;
    const count = Array.isArray(entriesRef) ? entriesRef.length : -1;
    const memo = projectionMemo.get(this as object);
    if (memo && memo.leafId === this.leafId && memo.count === count && memo.entriesRef === entriesRef) {
      return cloneProjection(memo.projection);
    }
    const projection = original.call(this);
    projectionMemo.set(this as object, { leafId: this.leafId, count, entriesRef, projection });
    return cloneProjection(projection);
  };
}

function scanSessionFileOffsets(filePath: string): Map<string, { offset: number; length: number }> {
  const offsets = new Map<string, { offset: number; length: number }>();
  let fd: number | undefined;
  try {
    fd = openSync(filePath, "r");
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let fileOffset = 0;
    let pending = Buffer.alloc(0);
    let pendingStart = 0;
    const addLine = (bytes: Buffer, start: number) => {
      if (bytes.length === 0) return;
      try {
        const entry = JSON.parse(bytes.toString("utf8")) as { id?: unknown };
        if (entry && typeof entry.id === "string") offsets.set(entry.id, { offset: start, length: bytes.length });
      } catch {
        // malformed lines are ignored like loadEntriesFromFile
      }
    };
    while (true) {
      const bytesRead = readSync(fd, buffer, 0, buffer.length, fileOffset);
      if (bytesRead === 0) break;
      const chunkOffset = fileOffset;
      fileOffset += bytesRead;
      let start = 0;
      let newline = buffer.indexOf(10, start);
      while (newline !== -1 && newline < bytesRead) {
        const bytes = pending.length
          ? Buffer.concat([pending, buffer.subarray(start, newline)])
          : buffer.subarray(start, newline);
        addLine(bytes, pending.length ? pendingStart : chunkOffset + start);
        pending = Buffer.alloc(0);
        pendingStart = 0;
        start = newline + 1;
        newline = buffer.indexOf(10, start);
      }
      if (start < bytesRead) {
        const tail = buffer.subarray(start, bytesRead);
        if (!pending.length) pendingStart = chunkOffset + start;
        pending = pending.length ? Buffer.concat([pending, tail]) : Buffer.from(tail);
      }
    }
    if (pending.length > 0) addLine(pending, pendingStart);
  } catch {
    // best effort
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  return offsets;
}

interface LazyFileState {
  file: string;
  fd: number;
  offsets: Map<string, { offset: number; length: number }>;
}
const lazyFileStates = new WeakMap<object, LazyFileState>();

type LazyEntry = {
  type?: string;
  id?: string;
  parentId?: string | null;
  message?: Record<string, unknown> & { content?: unknown; details?: unknown };
};

function compactedPathEntries(sm: {
  fileEntries?: unknown[];
  leafId?: string | null;
  byId?: Map<string, unknown>;
}): LazyEntry[] {
  if (!Array.isArray(sm.fileEntries) || !sm.leafId) return [];
  const byId = sm.byId instanceof Map ? sm.byId : new Map<string, LazyEntry>();
  const path: LazyEntry[] = [];
  let current = byId.get(sm.leafId) as LazyEntry | undefined;
  if (!current) {
    for (const raw of sm.fileEntries) {
      const entry = raw as LazyEntry;
      if (entry && typeof entry.id === "string") byId.set(entry.id, entry);
    }
    current = byId.get(sm.leafId) as LazyEntry | undefined;
  }
  while (current) {
    path.push(current);
    current = current.parentId ? (byId.get(current.parentId) as LazyEntry | undefined) : undefined;
  }
  path.reverse();
  let compactionIndex = -1;
  for (let i = path.length - 1; i >= 0; i--) {
    if (path[i]?.type === "compaction") {
      compactionIndex = i;
      break;
    }
  }
  if (compactionIndex < 0) return [];
  const compaction = path[compactionIndex] as LazyEntry & { firstKeptEntryId?: string };
  const firstKeptEntryId = compaction.firstKeptEntryId;
  let end = compactionIndex;
  if (firstKeptEntryId) {
    const keptIndex = path.findIndex((entry) => entry.id === firstKeptEntryId);
    if (keptIndex >= 0 && keptIndex < compactionIndex) end = keptIndex;
  }
  return path.slice(0, end).filter((entry) => entry.type === "message");
}

function releaseCompactedHistory(sm: {
  persist?: boolean;
  sessionFile?: string;
  fileEntries?: unknown[];
  leafId?: string | null;
  byId?: Map<string, unknown>;
}): void {
  if (!sm.persist || !sm.sessionFile || !Array.isArray(sm.fileEntries)) return;
  const oldEntries = compactedPathEntries(sm).filter(
    (entry) =>
      !LAZY_ENTRIES.has(entry) &&
      entry.message &&
      typeof entry.message === "object" &&
      typeof entry.id === "string" &&
      typeof sm.sessionFile === "string",
  );
  if (oldEntries.length === 0) return;
  const file = sm.sessionFile;
  const loadState = (
    sm.fileEntries as unknown as Record<
      symbol,
      { offsets?: Map<string, { offset: number; length: number }> } | undefined
    >
  )[Symbol.for("free-pi.lazy-load-state")];
  let state = lazyFileStates.get(sm);
  if (!state || state.file !== file) {
    let fd: number;
    try {
      fd = openSync(file, "r");
    } catch {
      return;
    }
    const offsets = new Map<string, { offset: number; length: number }>();
    if (loadState?.offsets instanceof Map) {
      for (const [id, pos] of loadState.offsets) offsets.set(id, pos);
    }
    state = { file, fd, offsets };
    lazyFileStates.set(sm, state);
  }
  const missing = oldEntries.some((entry) => !state!.offsets.has(entry.id!));
  if (missing) {
    const fresh = scanSessionFileOffsets(file);
    for (const [id, pos] of fresh) state.offsets.set(id, pos);
  }
  for (const entry of oldEntries) {
    const pos = state.offsets.get(entry.id!);
    if (!pos || pos.length === 0) continue;
    const message = entry.message!;
    const readEntry = () => {
      try {
        const buffer = Buffer.allocUnsafe(pos.length);
        if (readSync(state!.fd, buffer, 0, pos.length, pos.offset) !== pos.length) return undefined;
        return JSON.parse(buffer.toString("utf8")) as { message?: Record<string, unknown> };
      } catch {
        return undefined;
      }
    };
    const makeLazy = (
      target: Record<string, unknown>,
      key: string,
      pick: (entry: { message?: Record<string, unknown> }) => unknown,
    ) => {
      if (!Object.hasOwn(target, key)) return;
      let overridden = false;
      let override: unknown;
      Object.defineProperty(target, key, {
        enumerable: true,
        configurable: true,
        get: () => (overridden ? override : pick(readEntry() ?? {})),
        set: (value: unknown) => {
          overridden = true;
          override = value;
        },
      });
    };
    makeLazy(message, "content", (parsed) => parsed.message?.content);
    makeLazy(message, "details", (parsed) => parsed.message?.details);
    LAZY_ENTRIES.add(entry);
  }
}

export function patchSessionManagerMemoryRelease(proto: object): void {
  const p = proto as Record<symbol, boolean> & {
    _loadEntries?: (...args: unknown[]) => unknown;
    appendCompaction?: (...args: unknown[]) => unknown;
  };
  if (p[MEMORY_PATCHED]) return;
  p[MEMORY_PATCHED] = true;
  if (typeof p._loadEntries === "function") {
    const originalLoad = p._loadEntries;
    p._loadEntries = function (this: Parameters<typeof releaseCompactedHistory>[0], ...args: unknown[]) {
      const result = originalLoad.apply(this, args);
      try {
        releaseCompactedHistory(this);
      } catch {
        // memory release is best effort; never break session loading
      }
      return result;
    };
  }
  if (typeof p.appendCompaction === "function") {
    const originalAppend = p.appendCompaction;
    p.appendCompaction = function (this: Parameters<typeof releaseCompactedHistory>[0], ...args: unknown[]) {
      const result = originalAppend.apply(this, args);
      try {
        releaseCompactedHistory(this);
      } catch {
        // memory release is best effort; never break compaction
      }
      return result;
    };
  }
}

export function installSessionResilience(opts?: { onNotice?: NoticeSink }): void {
  if (opts?.onNotice) {
    defaultNotifier.setNoticeSink(opts.onNotice);
  }
  patchSessionManagerPrototype(SessionManager.prototype, defaultNotifier);
  patchSessionManagerMemoryRelease(SessionManager.prototype);
  patchProjectionMemoPrototype(SessionManager.prototype);
  patchAgentSessionBoundaryPrototype(AgentSession.prototype);
  patchExtensionRunnerPrototype(ExtensionRunner.prototype, defaultNotifier);
}
