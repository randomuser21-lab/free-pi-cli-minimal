import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureManagedToolsBinaries, findExecutableOnPath } from "../src/managed-tools";

describe("managed rg/fd binaries", () => {
  test("findExecutableOnPath skips directories and non-executable files", () => {
    const dir = mkdtempSync(join(tmpdir(), "managed-tools-path-"));
    try {
      const tools = join(dir, "tools");
      mkdirSync(join(tools, "rg"), { recursive: true });
      writeFileSync(join(tools, "fd"), "not executable");
      writeFileSync(join(tools, "fdfind"), "#!/bin/sh\nexit 0\n");
      chmodSync(join(tools, "fdfind"), 0o755);
      expect(findExecutableOnPath(["rg"], tools, "linux")).toBeUndefined();
      expect(findExecutableOnPath(["fd", "fdfind"], tools, "linux")).toBe(join(tools, "fdfind"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("links rg/fd into the agent bin dir once and leaves existing binaries alone", () => {
    const dir = mkdtempSync(join(tmpdir(), "managed-tools-agent-"));
    try {
      const system = join(dir, "system");
      mkdirSync(system, { recursive: true });
      for (const name of ["rg", "fd"]) {
        writeFileSync(join(system, name), `#!/bin/sh\necho ${name}\n`);
        chmodSync(join(system, name), 0o755);
      }
      const agentDir = join(dir, "agent");
      expect(ensureManagedToolsBinaries(agentDir, { envPath: system, platform: "linux" }).sort()).toEqual(["fd", "rg"]);
      for (const name of ["rg", "fd"]) {
        expect(existsSync(join(agentDir, "bin", name))).toBe(true);
        expect(readFileSync(join(agentDir, "bin", name), "utf8")).toContain(`echo ${name}`);
      }
      // A second call is a no-op and keeps the user's replacement binary.
      writeFileSync(join(agentDir, "bin", "rg"), "custom");
      expect(ensureManagedToolsBinaries(agentDir, { envPath: system, platform: "linux" })).toEqual([]);
      expect(readFileSync(join(agentDir, "bin", "rg"), "utf8")).toBe("custom");

      // A broken symlink is replaced instead of making the tool unusable.
      rmSync(join(agentDir, "bin", "fd"));
      symlinkSync(join(dir, "missing-fd"), join(agentDir, "bin", "fd"));
      expect(() => ensureManagedToolsBinaries(agentDir, { envPath: system, platform: "linux" })).not.toThrow();
      expect(lstatSync(join(agentDir, "bin", "fd")).isSymbolicLink() || existsSync(join(agentDir, "bin", "fd"))).toBe(
        true,
      );
      expect(readFileSync(join(agentDir, "bin", "fd"), "utf8")).toContain("echo fd");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("links rtk from PATH into the agent bin dir too", () => {
    const dir = mkdtempSync(join(tmpdir(), "managed-tools-rtk-"));
    try {
      const system = join(dir, "system");
      mkdirSync(system, { recursive: true });
      writeFileSync(join(system, "rtk"), "#!/bin/sh\necho rtk\n");
      chmodSync(join(system, "rtk"), 0o755);
      const agentDir = join(dir, "agent");
      expect(ensureManagedToolsBinaries(agentDir, { envPath: system, platform: "linux" })).toEqual(["rtk"]);
      expect(existsSync(join(agentDir, "bin", "rtk"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("does nothing when PATH has no rg/fd", () => {
    const dir = mkdtempSync(join(tmpdir(), "managed-tools-empty-"));
    try {
      const agentDir = join(dir, "agent");
      expect(ensureManagedToolsBinaries(agentDir, { envPath: join(dir, "missing"), platform: "linux" })).toEqual([]);
      expect(existsSync(join(agentDir, "bin", "rg"))).toBe(false);
      expect(existsSync(join(agentDir, "bin", "fd"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
