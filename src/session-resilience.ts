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

import { createHash } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import {
  AgentSession,
  ExtensionRunner,
  SessionManager,
  sessionEntryToContextMessages,
} from "@earendil-works/pi-coding-agent";

const SESSION_MANAGER_PATCHED = Symbol.for("free-pi.session-manager-resilience");
const EXTENSION_RUNNER_PATCHED = Symbol.for("free-pi.extension-runner-resilience");
const BOUNDARY_PATCHED = Symbol.for("free-pi.agent-session-boundary-lazy");
const PROJECTION_PATCHED = Symbol.for("free-pi.session-manager-projection-memo");
const MEMORY_PATCHED = Symbol.for("free-pi.session-manager-memory-release");
const LAZY_LOAD_STATE = Symbol.for("free-pi.lazy-load-state");
const SIDECAR_LOADED = Symbol.for("free-pi.sidecar-loaded");
const LAZY_ENTRIES = new WeakSet<object>();

interface EntryOffset {
  offset: number;
  length: number;
}

// Offsets of lines appended during this session, so a compaction can release live
// history without re-reading and re-parsing the whole transcript file.
const appendedOffsets = new WeakMap<object, Map<string, EntryOffset>>();

function entryIdOf(entry: unknown): string | undefined {
  if (typeof entry !== "object" || entry === null) return undefined;
  const id = (entry as { id?: unknown }).id;
  return typeof id === "string" ? id : undefined;
}

function fileSize(file: string): number | undefined {
  try {
    return statSync(file).size;
  } catch {
    return undefined;
  }
}

function readExactSync(fd: number, length: number, offset: number): Buffer | undefined {
  if (!Number.isSafeInteger(length) || length < 0) return undefined;
  const buffer = Buffer.allocUnsafe(length);
  let read = 0;
  while (read < length) {
    const n = readSync(fd, buffer, read, length - read, offset + read);
    if (n <= 0) return undefined;
    read += n;
  }
  return buffer;
}

function sidecarRecordChecksum(previous: string, payload: string): string {
  return createHash("sha256").update(`${previous}\n${payload}`).digest("hex");
}

function hasCompactionEntry(entries: unknown): boolean {
  return (
    Array.isArray(entries) &&
    entries.some(
      (entry) => typeof entry === "object" && entry !== null && (entry as { type?: unknown }).type === "compaction",
    )
  );
}

function offsetsMapFromFile(file: string, entries: unknown[]): Map<string, EntryOffset> {
  const offsetList = lineOffsetsOfFile(file);
  const offsets = new Map<string, EntryOffset>();
  if (!offsetList || offsetList.length !== entries.length) return offsets;
  for (let i = 0; i < entries.length; i++) {
    const id = entryIdOf(entries[i]);
    if (id !== undefined) offsets.set(id, offsetList[i]!);
  }
  return offsets;
}

type NoticeSink = (message: string) => void;

interface SessionResilienceState {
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

interface SessionManagerLike {
  persist?: boolean;
  sessionFile?: string;
  sessionId?: string;
  flushed?: boolean;
  fileEntries?: unknown[];
  _hasConversation?: () => boolean;
  _setSessionFile?(sessionFile: string, preloadedFileEntries?: unknown[]): void;
  _persist(entry: unknown): void;
  _rewriteFile(): void;
}

// Sidecar byte-offset index next to the JSONL transcript: O(1) resume without scanning the whole file.
const SIDECAR_MAGIC = "FPIIDX1";
function sidecarPathFor(file: string): string {
  return `${file}.idx`;
}
function removeSidecar(file: string): void {
  try {
    unlinkSync(sidecarPathFor(file));
  } catch {
    // best effort
  }
}
function lineOffsetsOfFile(file: string): Array<{ offset: number; length: number }> | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(file, "r");
    const size = statSync(file).size;
    if (size === 0) {
      const empty = Buffer.allocUnsafe(1);
      if (readSync(fd, empty, 0, 1, 0) !== 0) return undefined;
      return [];
    }
    const last = Buffer.allocUnsafe(1);
    if (readSync(fd, last, 0, 1, size - 1) !== 1 || last[0] !== 10) return undefined;
    const buffer = Buffer.allocUnsafe(1 << 20);
    const out: Array<{ offset: number; length: number }> = [];
    let fileOffset = 0;
    let carry: Buffer | null = null;
    let carryStart = 0;
    const addLine = (bytes: Buffer, start: number) => {
      // Empty lines are not session entries; skip them instead of disabling the sidecar.
      if (bytes.length === 0) return true;
      out.push({ offset: start, length: bytes.length });
      return true;
    };
    for (;;) {
      const bytesRead = readSync(fd, buffer, 0, buffer.length, fileOffset);
      if (bytesRead === 0) break;
      const chunkStart = fileOffset;
      fileOffset += bytesRead;
      let start = 0;
      for (;;) {
        const nl = buffer.indexOf(10, start);
        if (nl === -1 || nl >= bytesRead) break;
        const ok = carry
          ? addLine(Buffer.concat([carry, buffer.subarray(start, nl)]), carryStart)
          : addLine(buffer.subarray(start, nl), chunkStart + start);
        if (!ok) return undefined;
        carry = null;
        start = nl + 1;
      }
      if (start < bytesRead) {
        const tail = buffer.subarray(start, bytesRead);
        if (!carry) carryStart = chunkStart + start;
        carry = carry ? Buffer.concat([carry, tail]) : Buffer.from(tail);
      }
    }
    return out;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function sidecarStub(entry: unknown): { json: string; flags: number } {
  const record = entry as {
    type?: unknown;
    message?: Record<string, unknown>;
  };
  if (record?.type === "message" && record.message && typeof record.message === "object") {
    const message = record.message;
    let flags = 0;
    if (Object.hasOwn(message, "content")) flags |= 1;
    if (Object.hasOwn(message, "details")) flags |= 2;
    const stubMessage: Record<string, unknown> = {};
    for (const key of Object.keys(message)) {
      // Keep property order stable while avoiding reads of lazy fields.
      if (key === "content" || key === "details") {
        stubMessage[key] = null;
        continue;
      }
      stubMessage[key] = message[key];
    }
    return { json: JSON.stringify({ ...record, message: stubMessage }), flags };
  }
  return { json: JSON.stringify(entry), flags: 0 };
}

function writeSidecarFromEntries(file: string, entries: unknown[]): void {
  try {
    if (!Array.isArray(entries) || entries.length === 0 || !hasCompactionEntry(entries)) return;
    const resolved = resolve(file);
    const offsets = lineOffsetsOfFile(resolved);
    if (!offsets || offsets.length !== entries.length) return;
    const lines = [SIDECAR_MAGIC];
    let checksum = "0";
    for (let i = 0; i < entries.length; i++) {
      const { json, flags } = sidecarStub(entries[i]);
      if (json.includes("\n")) return;
      const payload = `${offsets[i]!.offset}\t${offsets[i]!.length}\t${flags}\t${json}`;
      checksum = sidecarRecordChecksum(checksum, payload);
      lines.push(`${payload}\t${checksum}`);
    }
    const target = sidecarPathFor(resolved);
    const tmp = `${target}.tmp.${process.pid}.${Math.random().toString(36).slice(2)}`;
    try {
      writeFileSync(tmp, `${lines.join("\n")}\n`, { mode: 0o600 });
      chmodSync(tmp, 0o600);
      renameSync(tmp, target);
    } catch {
      try {
        rmSync(tmp, { force: true });
      } catch {}
    }
  } catch {
    // best effort: resume falls back to the scanning loader
  }
}

function attachSidecarLazyField(
  target: Record<string, unknown>,
  key: string,
  file: string,
  offset: number,
  length: number,
  expectedId?: string,
): void {
  let loaded = false;
  let value: unknown;
  Object.defineProperty(target, key, {
    enumerable: true,
    configurable: true,
    get() {
      if (!loaded) {
        let fd: number | undefined;
        try {
          fd = openSync(file, "r");
          const buffer = readExactSync(fd, length, offset);
          if (buffer) {
            const parsed = JSON.parse(buffer.toString("utf8")) as { id?: unknown; message?: Record<string, unknown> };
            if (expectedId === undefined || parsed?.id === undefined || parsed.id === expectedId) {
              value = parsed?.message?.[key];
              loaded = true;
            }
          }
        } catch {
          // keep fallback undefined on read failure
        } finally {
          if (fd !== undefined) {
            try {
              closeSync(fd);
            } catch {}
          }
        }
      }
      return value;
    },
    set(next: unknown) {
      value = next;
      loaded = true;
    },
  });
}

function loadEntriesFromSidecar(sessionFile: string): unknown[] | undefined {
  let fd: number | undefined;
  try {
    const file = resolve(sessionFile);
    const idxFile = sidecarPathFor(file);
    if (!existsSync(file)) {
      // Never keep summaries/messages indexed for a transcript that no longer exists.
      if (existsSync(idxFile)) rmSync(idxFile, { force: true });
      return undefined;
    }
    if (!existsSync(idxFile)) return undefined;
    const stat = statSync(file);
    if (!stat.isFile() || stat.size === 0) return undefined;
    const raw = readFileSync(idxFile, "utf8");
    const lines = raw.split("\n");
    if (lines[0] !== SIDECAR_MAGIC) return undefined;
    const records: Array<{ offset: number; length: number; flags: number; json: string }> = [];
    let previousChecksum = "0";
    for (let i = 1; i < lines.length; i++) {
      const line = lines[i]!;
      if (!line) continue;
      const tab1 = line.indexOf("\t");
      const tab2 = line.indexOf("\t", tab1 + 1);
      const tab3 = line.indexOf("\t", tab2 + 1);
      const tab4 = line.indexOf("\t", tab3 + 1);
      if (tab1 <= 0 || tab2 <= tab1 || tab3 <= tab2 || tab4 <= tab3) return undefined;
      const offset = Number(line.slice(0, tab1));
      const length = Number(line.slice(tab1 + 1, tab2));
      const flags = Number(line.slice(tab2 + 1, tab3));
      if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0) return undefined;
      if (!Number.isFinite(flags)) return undefined;
      const payload = line.slice(0, tab4);
      const checksum = line.slice(tab4 + 1);
      if (checksum !== sidecarRecordChecksum(previousChecksum, payload)) return undefined;
      previousChecksum = checksum;
      records.push({ offset, length, flags, json: line.slice(tab3 + 1, tab4) });
    }
    if (records.length === 0) return undefined;
    const last = records[records.length - 1]!;
    if (last.offset + last.length + 1 !== stat.size) return undefined;
    // Verify the session header still matches the sidecar first record.
    let header: { type?: unknown; id?: unknown };
    try {
      header = JSON.parse(records[0]!.json) as { type?: unknown; id?: unknown };
    } catch {
      return undefined;
    }
    if (header.type !== "session" || typeof header.id !== "string") return undefined;
    const checkFd = openSync(file, "r");
    try {
      const headerCheck = readExactSync(checkFd, records[0]!.length, records[0]!.offset);
      if (!headerCheck) return undefined;
      const parsedHeader = JSON.parse(headerCheck.toString("utf8")) as { id?: unknown };
      if (parsedHeader.id !== header.id) return undefined;
    } catch {
      return undefined;
    } finally {
      closeSync(checkFd);
    }
    let lastCompactionIndex = -1;
    for (let i = records.length - 1; i >= 0; i--) {
      if (records[i]!.json.includes('"type":"compaction"')) {
        try {
          const parsed = JSON.parse(records[i]!.json) as { type?: unknown };
          if (parsed?.type === "compaction") {
            lastCompactionIndex = i;
            break;
          }
        } catch {
          // ignore malformed compaction stub
        }
      }
    }
    if (lastCompactionIndex < 0) return undefined;
    fd = openSync(file, "r");
    const entries: unknown[] = [];
    const offsets = new Map<string, EntryOffset>();
    for (let i = 0; i < lastCompactionIndex; i++) {
      const record = records[i]!;
      let entry: Record<string, unknown>;
      try {
        entry = JSON.parse(record.json) as Record<string, unknown>;
      } catch {
        return undefined;
      }
      if (
        record.flags &&
        fd !== undefined &&
        entry.type === "message" &&
        entry.message &&
        typeof entry.message === "object"
      ) {
        const message = entry.message as Record<string, unknown>;
        const expectedId = typeof entry.id === "string" ? entry.id : undefined;
        if (record.flags & 1)
          attachSidecarLazyField(message, "content", file, record.offset, record.length, expectedId);
        if (record.flags & 2)
          attachSidecarLazyField(message, "details", file, record.offset, record.length, expectedId);
        LAZY_ENTRIES.add(entry);
      }
      if (typeof entry.id === "string") offsets.set(entry.id, { offset: record.offset, length: record.length });
      entries.push(entry);
    }
    // Parse entries from the last compaction onward in one read so the live tail is fully hydrated.
    const tailStart = records[lastCompactionIndex]!.offset;
    const tail = readExactSync(fd, stat.size - tailStart, tailStart);
    if (!tail) return undefined;
    const tailLines = tail.toString("utf8").split("\n");
    const expected = records.length - lastCompactionIndex;
    let parsedCount = 0;
    for (const line of tailLines) {
      if (!line) continue;
      let entry: Record<string, unknown>;
      try {
        entry = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return undefined;
      }
      const record = records[lastCompactionIndex + parsedCount];
      if (record && typeof entry.id === "string") {
        offsets.set(entry.id, { offset: record.offset, length: record.length });
      }
      entries.push(entry);
      parsedCount++;
    }
    if (parsedCount !== expected) return undefined;
    if (entries.length !== records.length) return undefined;
    Object.defineProperty(entries, LAZY_LOAD_STATE, { value: { offsets }, enumerable: false, configurable: true });
    Object.defineProperty(entries, SIDECAR_LOADED, { value: true, enumerable: false, configurable: true });
    closeSync(fd);
    fd = undefined;
    return entries;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function readSidecarLastInfo(idxFile: string): { end: number; checksum: string } | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(idxFile, "r");
    const size = statSync(idxFile).size;
    if (size === 0) return undefined;
    const head = Buffer.allocUnsafe(Math.min(size, 32));
    readSync(fd, head, 0, head.length, 0);
    if (!head.toString("utf8", 0, Math.min(head.length, SIDECAR_MAGIC.length)).startsWith(SIDECAR_MAGIC))
      return undefined;
    // Grow the tail window until the last complete line is available, even when a compaction
    // summary makes the last record larger than the initial 64 KiB window.
    let chunkSize = Math.min(size, 65536);
    for (;;) {
      const tail = readExactSync(fd, chunkSize, size - chunkSize);
      if (!tail) return undefined;
      const text = tail.toString("utf8");
      const trimmed = text.endsWith("\n") ? text.slice(0, -1) : text;
      const lastNl = trimmed.lastIndexOf("\n");
      const reachedStart = chunkSize === size;
      if (lastNl === -1 && !reachedStart) {
        chunkSize = Math.min(size, chunkSize * 2);
        continue;
      }
      const lastLine = lastNl === -1 ? trimmed : trimmed.slice(lastNl + 1);
      const tab1 = lastLine.indexOf("\t");
      const tab2 = lastLine.indexOf("\t", tab1 + 1);
      const tab3 = lastLine.indexOf("\t", tab2 + 1);
      const tab4 = lastLine.indexOf("\t", tab3 + 1);
      if (tab1 <= 0 || tab2 <= tab1 || tab3 <= tab2 || tab4 <= tab3) return undefined;
      const offset = Number(lastLine.slice(0, tab1));
      const length = Number(lastLine.slice(tab1 + 1, tab2));
      if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length)) return undefined;
      return { end: offset + length + 1, checksum: lastLine.slice(tab4 + 1) };
    }
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function appendSidecarEntry(file: string, entry: unknown, startOffset: number, entries: unknown[]): void {
  const idxFile = sidecarPathFor(resolve(file));
  if (!existsSync(idxFile)) {
    // Sidecars are only useful once a compaction exists; create one when the first compaction lands.
    if (hasCompactionEntry(entries)) writeSidecarFromEntries(file, entries);
    return;
  }
  const tailInfo = readSidecarLastInfo(idxFile);
  if (!tailInfo || tailInfo.end !== startOffset) {
    removeSidecar(file);
    return;
  }
  try {
    const serialized = JSON.stringify(entry);
    if (typeof serialized !== "string") return;
    const { json, flags } = sidecarStub(entry);
    if (json.includes("\n")) {
      removeSidecar(file);
      return;
    }
    const length = Buffer.byteLength(serialized);
    const payload = `${startOffset}\t${length}\t${flags}\t${json}`;
    const checksum = sidecarRecordChecksum(tailInfo.checksum, payload);
    appendFileSync(idxFile, `${payload}\t${checksum}\n`);
  } catch {
    removeSidecar(file);
  }
}

function writeEntriesAtomicallyTo(sessionFile: string, entries: unknown[]): Map<string, EntryOffset> {
  const offsets = new Map<string, EntryOffset>();
  // Materialize cached lazy values before replacing the file the lazy reader points at.
  materializeLazyFields(entries);
  mkdirSync(dirname(sessionFile), { recursive: true, mode: 0o700 });
  try {
    chmodSync(dirname(sessionFile), 0o700);
  } catch {}
  const tmp = `${sessionFile}.tmp.${process.pid}.${Math.random().toString(36).slice(2)}`;
  let offset = 0;
  const chunks: string[] = [];
  for (const entry of entries) {
    const line = `${JSON.stringify(entry)}\n`;
    chunks.push(line);
    const length = Buffer.byteLength(line, "utf8");
    const id = entryIdOf(entry);
    if (id !== undefined) offsets.set(id, { offset, length });
    offset += length;
  }
  try {
    writeFileSync(tmp, chunks.join(""), { mode: 0o600 });
    renameSync(tmp, sessionFile);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {}
    throw err;
  }
  return offsets;
}

function trackAppendedEntry(
  sm: object,
  entry: unknown,
  beforeSize: number | undefined,
  afterSize: number | undefined,
): void {
  if (beforeSize === undefined || afterSize === undefined || afterSize <= beforeSize) return;
  const id = entryIdOf(entry);
  if (id === undefined) return;
  let offsets = appendedOffsets.get(sm);
  if (!offsets) {
    offsets = new Map();
    appendedOffsets.set(sm, offsets);
  }
  offsets.set(id, { offset: beforeSize, length: afterSize - beforeSize });
}

function materializeLazyFields(entries: unknown): void {
  if (!Array.isArray(entries)) return;
  for (const raw of entries) {
    const entry = raw as { type?: unknown; message?: Record<string, unknown> } | null;
    if (entry?.type !== "message" || !entry.message || typeof entry.message !== "object") continue;
    for (const key of ["content", "details"]) {
      const desc = Object.getOwnPropertyDescriptor(entry.message, key);
      if (desc && typeof desc.get === "function") {
        try {
          void entry.message[key];
        } catch {
          // best effort: rewriting must not be stopped by a broken lazy entry
        }
      }
    }
  }
}

function syncSidecarFromEntries(file: string, entries: unknown[]): void {
  if (!hasCompactionEntry(entries)) {
    removeSidecar(file);
    return;
  }
  writeSidecarFromEntries(file, entries);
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
  const origSetSessionFile = p._setSessionFile;

  const notifyPersistFailure = (sm: SessionManagerLike, err: unknown) => {
    notifier.notifyOnce(
      noticeKeyFor(sm),
      `Could not save the session transcript to disk (${errorLabel(err)}). Continuing in memory for this session.`,
    );
  };

  p._rewriteFile = function (this: SessionManagerLike) {
    if (!this.persist || !this.sessionFile) return;
    try {
      mkdirSync(dirname(this.sessionFile), { recursive: true, mode: 0o700 });
      try {
        chmodSync(dirname(this.sessionFile), 0o700);
      } catch {}
      // _rewriteFile truncates the transcript in place: materialize lazy fields while the old
      // descriptor is still open, then close any lazy descriptor that pointed at the old inode.
      materializeLazyFields(this.fileEntries);
      closeLazyFileState(this);
      origRewrite.call(this);
      try {
        chmodSync(this.sessionFile, 0o600);
      } catch {}
      removeSidecar(this.sessionFile);
      appendedOffsets.delete(this);
      if (Array.isArray(this.fileEntries)) {
        appendedOffsets.set(this, offsetsMapFromFile(this.sessionFile, this.fileEntries));
        writeSidecarFromEntries(this.sessionFile, this.fileEntries);
      }
    } catch (err) {
      removeSidecar(this.sessionFile);
      appendedOffsets.delete(this);
      notifyPersistFailure(this, err);
    }
  };

  if (typeof origSetSessionFile === "function") {
    p._setSessionFile = function (this: SessionManagerLike, sessionFile: string, preloadedFileEntries?: unknown[]) {
      closeLazyFileState(this);
      let entriesToLoad = preloadedFileEntries;
      let loadedFromSidecar = false;
      if (entriesToLoad === undefined && this.persist && typeof sessionFile === "string") {
        const fromSidecar = loadEntriesFromSidecar(sessionFile);
        if (fromSidecar) {
          entriesToLoad = fromSidecar;
          loadedFromSidecar = true;
        }
      } else if (entriesToLoad !== undefined && typeof entriesToLoad === "object") {
        loadedFromSidecar = (entriesToLoad as unknown as Record<symbol, unknown>)[SIDECAR_LOADED] === true;
      }
      origSetSessionFile.call(this, sessionFile, entriesToLoad);
      if (!loadedFromSidecar && this.persist && this.sessionFile && Array.isArray(this.fileEntries)) {
        syncSidecarFromEntries(this.sessionFile, this.fileEntries);
      }
    };
  }

  p._persist = function (this: SessionManagerLike, entry: unknown) {
    if (!this.persist || !this.sessionFile) return;
    const file = this.sessionFile;
    const entries = Array.isArray(this.fileEntries) && this.fileEntries.length > 0 ? this.fileEntries : [entry];

    try {
      if (!this.flushed) {
        if (typeof this._hasConversation === "function" && !this._hasConversation()) return;
        mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
        try {
          chmodSync(dirname(file), 0o700);
        } catch {}
        if (existsSync(file)) {
          // If an empty placeholder file exists before first flush, populate it cleanly rather than failing on O_EXCL ("wx").
          const size = statSync(file).size;
          if (size === 0) {
            materializeLazyFields(entries);
            closeLazyFileState(this);
            appendedOffsets.set(this, writeEntriesAtomicallyTo(file, entries));
            this.flushed = true;
            syncSidecarFromEntries(file, entries);
            return;
          }
        }
        const beforeSize = fileSize(file);
        origPersist.call(this, entry);
        try {
          chmodSync(file, 0o600);
        } catch {}
        trackAppendedEntry(this, entry, beforeSize, fileSize(file));
        appendedOffsets.set(this, offsetsMapFromFile(file, entries));
        syncSidecarFromEntries(file, entries);
        return;
      }

      if (!existsSync(file)) {
        // Transcript file or directory was removed mid-session: recreate directory and full header+history cleanly.
        materializeLazyFields(entries);
        closeLazyFileState(this);
        appendedOffsets.set(this, writeEntriesAtomicallyTo(file, entries));
        syncSidecarFromEntries(file, entries);
        return;
      }

      const startOffset = fileSize(file);
      origPersist.call(this, entry);
      try {
        chmodSync(file, 0o600);
      } catch {}
      trackAppendedEntry(this, entry, startOffset, fileSize(file));
      appendSidecarEntry(file, entry, startOffset ?? 0, entries);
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
          materializeLazyFields(entries);
          closeLazyFileState(this);
          appendedOffsets.set(this, writeEntriesAtomicallyTo(file, entries));
          this.flushed = true;
          syncSidecarFromEntries(file, entries);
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

interface ExtensionRunnerLike {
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

type MutableMessageEntry = {
  type?: unknown;
  id?: unknown;
  parentId?: unknown;
  message?: { role?: unknown; provider?: unknown; model?: unknown };
};

/** O(new entries) fast path for append-only message turns on the active leaf. */
function incrementalProjection(
  memo: { leafId: unknown; count: number; entriesRef: unknown; projection: Projection },
  entriesRef: unknown[],
  count: number,
  leafId: unknown,
): Projection | undefined {
  const old = memo.projection;
  if (!Array.isArray(old.entries) || !Array.isArray(old.messages)) return undefined;
  const appended = entriesRef.slice(memo.count, count) as MutableMessageEntry[];
  if (appended.length === 0 || appended.length > 64) return undefined;
  let parent = memo.leafId;
  let leaf = memo.leafId;
  let model = old.model;
  const entries = old.entries.slice();
  const messages = old.messages.slice();
  for (const entry of appended) {
    if (entry?.type !== "message" || entry.parentId !== parent) return undefined;
    const message = entry.message;
    if (!message || message.role === "system") return undefined;
    const projected = sessionEntryToContextMessages(entry as never);
    if (projected.length === 0) return undefined;
    entries.push({ sourceEntry: entry, messages: projected });
    messages.push(...projected);
    if (message.role === "assistant") {
      model = { provider: message.provider, modelId: message.model };
    }
    parent = entry.id;
    leaf = entry.id;
  }
  if (leaf !== leafId) return undefined;
  return { ...old, entries, messages, model };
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
    if (memo && memo.entriesRef === entriesRef) {
      if (memo.leafId === this.leafId && memo.count === count) {
        return cloneProjection(memo.projection);
      }
      if (Array.isArray(entriesRef) && count > memo.count) {
        const incremental = incrementalProjection(memo, entriesRef, count, this.leafId);
        if (incremental) {
          projectionMemo.set(this as object, {
            leafId: this.leafId,
            count,
            entriesRef,
            projection: incremental,
          });
          return cloneProjection(incremental);
        }
      }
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
  dev: number;
  ino: number;
  offsets: Map<string, { offset: number; length: number }>;
}
const lazyFileStates = new WeakMap<object, LazyFileState>();

function closeLazyFileState(sm: object): void {
  const state = lazyFileStates.get(sm);
  if (!state) return;
  lazyFileStates.delete(sm);
  try {
    closeSync(state.fd);
  } catch {
    // already closed
  }
}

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

function hasLazyField(message: Record<string, unknown> | undefined): boolean {
  if (!message) return false;
  for (const key of ["content", "details"]) {
    const desc = Object.getOwnPropertyDescriptor(message, key);
    if (desc && typeof desc.get === "function") return true;
  }
  return false;
}

function releaseCompactedHistory(sm: {
  persist?: boolean;
  sessionFile?: string;
  fileEntries?: unknown[];
  leafId?: string | null;
  byId?: Map<string, unknown>;
}): void {
  if (!sm.persist || !sm.sessionFile || !Array.isArray(sm.fileEntries)) return;
  const candidates = compactedPathEntries(sm).filter(
    (entry) =>
      !LAZY_ENTRIES.has(entry) &&
      entry.message &&
      typeof entry.message === "object" &&
      typeof entry.id === "string" &&
      typeof sm.sessionFile === "string",
  );
  // Entries the transcript loader or sidecar already installed lazy getters for need no second reader.
  const oldEntries: LazyEntry[] = [];
  for (const entry of candidates) {
    if (hasLazyField(entry.message)) {
      LAZY_ENTRIES.add(entry);
      continue;
    }
    oldEntries.push(entry);
  }
  if (oldEntries.length === 0) return;
  const file = sm.sessionFile;
  const loadState = (sm.fileEntries as unknown as Record<symbol, { offsets?: Map<string, EntryOffset> } | undefined>)[
    LAZY_LOAD_STATE
  ];
  let state = lazyFileStates.get(sm);
  if (state && state.file === file) {
    let current: { dev: number; ino: number } | undefined;
    try {
      current = statSync(file);
    } catch {
      current = undefined;
    }
    if (!current || current.dev !== state.dev || current.ino !== state.ino) {
      closeLazyFileState(sm);
      state = undefined;
    }
  } else if (state) {
    closeLazyFileState(sm);
    state = undefined;
  }
  if (!state) {
    let fd: number | undefined;
    let info: { dev: number; ino: number };
    try {
      fd = openSync(file, "r");
      info = statSync(file);
    } catch {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {}
      }
      return;
    }
    const offsets = new Map<string, EntryOffset>();
    if (loadState?.offsets instanceof Map) {
      for (const [id, pos] of loadState.offsets) offsets.set(id, pos);
    }
    const appended = appendedOffsets.get(sm);
    if (appended) {
      for (const [id, pos] of appended) offsets.set(id, pos);
    }
    state = { file, fd, dev: info.dev, ino: info.ino, offsets };
    lazyFileStates.set(sm, state);
  } else {
    const appended = appendedOffsets.get(sm);
    if (appended) {
      for (const [id, pos] of appended) state.offsets.set(id, pos);
    }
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
        const buffer = readExactSync(state!.fd, pos.length, pos.offset);
        if (!buffer) return undefined;
        const parsed = JSON.parse(buffer.toString("utf8")) as { id?: unknown; message?: Record<string, unknown> };
        if (parsed.id !== undefined && parsed.id !== entry.id) return undefined;
        return parsed;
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
      let loaded = false;
      let value: unknown;
      let overridden = false;
      let override: unknown;
      Object.defineProperty(target, key, {
        enumerable: true,
        configurable: true,
        get: () => {
          if (overridden) return override;
          if (loaded) return value;
          const parsed = readEntry();
          if (parsed) {
            value = pick(parsed);
            loaded = true;
          }
          return value;
        },
        set: (next: unknown) => {
          overridden = true;
          override = next;
        },
      });
    };
    makeLazy(message, "content", (parsed) => parsed.message?.content);
    makeLazy(message, "details", (parsed) => parsed.message?.details);
    LAZY_ENTRIES.add(entry);
  }
}

function patchSessionManagerMemoryRelease(proto: object): void {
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

export function setSessionResilienceNoticeSink(sink: NoticeSink): void {
  defaultNotifier.setNoticeSink(sink);
}

export function installSessionResilience(opts?: { onNotice?: NoticeSink }): void {
  if (opts?.onNotice) {
    defaultNotifier.setNoticeSink(opts.onNotice);
  }
  const sessionManagerCtor = SessionManager as unknown as {
    freePiLoadEntriesFromSidecar?: (path: string) => unknown[] | undefined;
  };
  if (typeof sessionManagerCtor.freePiLoadEntriesFromSidecar !== "function") {
    sessionManagerCtor.freePiLoadEntriesFromSidecar = loadEntriesFromSidecar;
  }
  patchSessionManagerPrototype(SessionManager.prototype, defaultNotifier);
  patchSessionManagerMemoryRelease(SessionManager.prototype);
  patchProjectionMemoPrototype(SessionManager.prototype);
  patchAgentSessionBoundaryPrototype(AgentSession.prototype);
  patchExtensionRunnerPrototype(ExtensionRunner.prototype, defaultNotifier);
}
