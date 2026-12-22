import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { atomicRename, atomicRenameSync } from "../src/atomic-rename";

describe("atomicRename (async)", () => {
  test("delegates to the rename implementation", async () => {
    const calls: Array<[string, string]> = [];
    await atomicRename("a.tmp", "a.json", {
      renameImpl: async (from, to) => {
        calls.push([from, to]);
      },
    });
    expect(calls).toEqual([["a.tmp", "a.json"]]);
  });

  test("propagates rename errors", async () => {
    await expect(
      atomicRename("missing.tmp", "a.json", {
        renameImpl: async () => {
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        },
      }),
    ).rejects.toThrow("ENOENT");
  });

  test("renames a real file on disk", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fp-atomic-async-"));
    try {
      const from = join(dir, "from.tmp");
      const to = join(dir, "to.json");
      writeFileSync(from, '{"ok":true}');
      await atomicRename(from, to);
      expect(existsSync(from)).toBe(false);
      expect(readFileSync(to, "utf8")).toBe('{"ok":true}');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("atomicRenameSync", () => {
  test("delegates to the synchronous rename implementation", () => {
    const calls: Array<[string, string]> = [];
    atomicRenameSync("a.tmp", "a.json", {
      renameSyncImpl: (from, to) => {
        calls.push([from, to]);
      },
    });
    expect(calls).toEqual([["a.tmp", "a.json"]]);
  });

  test("propagates rename errors", () => {
    expect(() =>
      atomicRenameSync("a.tmp", "a.json", {
        renameSyncImpl: () => {
          throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
        },
      }),
    ).toThrow("EBUSY");
  });

  test("renames a real file on disk", () => {
    const dir = mkdtempSync(join(tmpdir(), "fp-atomic-sync-"));
    try {
      const from = join(dir, "from.tmp");
      const to = join(dir, "to.json");
      writeFileSync(from, '{"sync":true}');
      atomicRenameSync(from, to);
      expect(existsSync(from)).toBe(false);
      expect(readFileSync(to, "utf8")).toBe('{"sync":true}');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
