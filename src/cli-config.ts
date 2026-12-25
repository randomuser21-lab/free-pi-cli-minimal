// Opt-out config at ~/.free-pi/config.json. Readers fail open — a broken file
// can never silently disable the version check's safety net: autoUpdate and
// choicePrompts default ON (only strict `false` turns them off), and
// spendBonusCredits defaults to ask (only strict `true` means auto).
// writeSpendBonusCredits is the file's only writer: it preserves every other
// key, creates the folder when missing, and renames a sibling temp file into
// place.
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { atomicRenameSync } from "./atomic-rename";

/** Off-switch for ask_user: only an owner-set `{"choicePrompts":false}` turns it off. Fails open (true). */
export function readChoicePrompts(configPath: string): boolean {
  try {
    const parsed: unknown = JSON.parse(readFileSync(configPath, "utf8"));
    return (parsed as { choicePrompts?: unknown } | null)?.choicePrompts !== false;
  } catch {
    return true;
  }
}

/** Saved-credits gate: strict `true` = auto (never ask); absent, false, or an unreadable file = ask. */
export function readSpendBonusCredits(configPath: string): boolean {
  try {
    const parsed: unknown = JSON.parse(readFileSync(configPath, "utf8"));
    return (parsed as { spendBonusCredits?: unknown } | null)?.spendBonusCredits === true;
  } catch {
    return false;
  }
}

/** Secret Shield preference left by the original CLI: `true`, `false`, or `undefined` when absent/unreadable. */
export function readSecretShield(configPath: string): boolean | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(configPath, "utf8"));
    const value = (parsed as { secretShield?: unknown } | null)?.secretShield;
    return typeof value === "boolean" ? value : undefined;
  } catch {
    return undefined;
  }
}

function writeConfigKey(configPath: string, key: string, value: boolean): boolean {
  const tmpPath = `${configPath}.${process.pid}.tmp`;
  try {
    let parsed: Record<string, unknown> = {};
    try {
      const existing: unknown = JSON.parse(readFileSync(configPath, "utf8"));
      if (existing !== null && typeof existing === "object" && !Array.isArray(existing))
        parsed = existing as Record<string, unknown>;
    } catch (err) {
      // Only "does not exist" starts fresh. An unreadable or unparseable existing file writes nothing.
      if ((err as { code?: unknown })?.code !== "ENOENT") return false;
    }
    parsed[key] = value;
    mkdirSync(dirname(configPath), { recursive: true, mode: 0o700 });
    writeFileSync(tmpPath, `${JSON.stringify(parsed, null, 2)}\n`, { mode: 0o600 });
    chmodSync(tmpPath, 0o600);
    atomicRenameSync(tmpPath, configPath);
    return true;
  } catch {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // Best effort: a leftover temp file is overwritten by the next write.
    }
    return false;
  }
}

/**
 * Sets spendBonusCredits and keeps every other key (notably autoUpdate and choicePrompts). Creates the folder when
 * missing, writes a per-process sibling temp file (so two CLIs cannot rename each other's) and renames it into place.
 * An existing file that cannot be read — a permission error, malformed JSON — is left alone: the user may have
 * hand-edited it, so nothing is written over it. Only a missing file starts a new object. Never throws; false on
 * failure.
 */
export function writeSpendBonusCredits(configPath: string, value: boolean): boolean {
  return writeConfigKey(configPath, "spendBonusCredits", value);
}
