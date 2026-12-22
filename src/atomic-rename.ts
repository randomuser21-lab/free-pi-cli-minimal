// Atomic rename helpers (POSIX).
import { renameSync } from "node:fs";
import { rename } from "node:fs/promises";

export interface AtomicRenameOptions {
  /** Override async rename implementation for testing. */
  renameImpl?: (from: string, to: string) => Promise<void>;
  /** Override sync rename implementation for testing. */
  renameSyncImpl?: (from: string, to: string) => void;
}

export async function atomicRename(from: string, to: string, opts: AtomicRenameOptions = {}): Promise<void> {
  await (opts.renameImpl ?? rename)(from, to);
}

export function atomicRenameSync(from: string, to: string, opts: AtomicRenameOptions = {}): void {
  (opts.renameSyncImpl ?? renameSync)(from, to);
}
