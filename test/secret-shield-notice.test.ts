import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readSecretShield } from "../src/cli-config";
import {
  REMOVED_SLASH_COMMANDS,
  removedSlashCommandMessage,
  SECRET_SHIELD_REMOVED_COMMAND_MESSAGE,
  SECRET_SHIELD_REMOVED_NOTICE,
  secretShieldRemovalNotice,
} from "../src/secret-shield-notice";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "freepi-shield-notice-"));
  dirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of dirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

describe("readSecretShield", () => {
  test("reads strict booleans, undefined for missing/malformed", () => {
    const dir = tempDir();
    const configPath = join(dir, "config.json");
    expect(readSecretShield(configPath)).toBeUndefined();
    writeFileSync(configPath, JSON.stringify({ secretShield: true }));
    expect(readSecretShield(configPath)).toBe(true);
    writeFileSync(configPath, JSON.stringify({ secretShield: false }));
    expect(readSecretShield(configPath)).toBe(false);
    writeFileSync(configPath, JSON.stringify({ secretShield: "yes" }));
    expect(readSecretShield(configPath)).toBeUndefined();
    writeFileSync(configPath, "not json");
    expect(readSecretShield(configPath)).toBeUndefined();
  });
});

describe("secretShieldRemovalNotice", () => {
  test("returns undefined when no legacy setting or vault exists", () => {
    const dir = tempDir();
    const configPath = join(dir, "config.json");
    writeFileSync(configPath, JSON.stringify({ secretShield: false }));
    expect(secretShieldRemovalNotice(dir, configPath)).toBeUndefined();
    expect(existsSync(join(dir, "secret-shield-removed-warned"))).toBe(false);
  });

  test("warns once when secretShield is true, with the migration message", () => {
    const dir = tempDir();
    const configPath = join(dir, "config.json");
    writeFileSync(configPath, JSON.stringify({ secretShield: true }));
    expect(secretShieldRemovalNotice(dir, configPath)).toBe(SECRET_SHIELD_REMOVED_NOTICE);
    expect(existsSync(join(dir, "secret-shield-removed-warned"))).toBe(true);
    expect(secretShieldRemovalNotice(dir, configPath)).toBeUndefined();
    expect(SECRET_SHIELD_REMOVED_NOTICE).toContain("no longer hidden");
    expect(SECRET_SHIELD_REMOVED_NOTICE).toContain("/secret-shield");
  });

  test("warns when a legacy secret-vault.json exists even without the config key", () => {
    const dir = tempDir();
    const configPath = join(dir, "config.json");
    writeFileSync(join(dir, "secret-vault.json"), "{}\n");
    expect(secretShieldRemovalNotice(dir, configPath)).toBe(SECRET_SHIELD_REMOVED_NOTICE);
    expect(secretShieldRemovalNotice(dir, configPath)).toBeUndefined();
  });

  test("command interception message explains the removal", () => {
    expect(SECRET_SHIELD_REMOVED_COMMAND_MESSAGE).toContain("Secret Shield was removed");
    expect(SECRET_SHIELD_REMOVED_COMMAND_MESSAGE).toContain("secretShield");
  });

  test("removed upstream slash commands are intercepted with a clear notice", () => {
    for (const name of ["update", "whats-new", "share", "buy-credits", "todos", "undo", "connect", "goal"]) {
      expect(REMOVED_SLASH_COMMANDS.has(name)).toBe(true);
      expect(removedSlashCommandMessage(name)).toBe(`/${name} was removed from free-pi-cli.`);
    }
  });
});
