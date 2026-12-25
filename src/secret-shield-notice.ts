// Secret Shield was removed from this fork. Users coming from the original CLI may still have
// `secretShield: true` in config.json or a local secret-vault.json; warn once and intercept the
// old slash command so it is never sent to the model as a normal message.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readSecretShield } from "./cli-config";
import { getConfigPath } from "./paths";

export const SECRET_SHIELD_REMOVED_NOTICE =
  'Secret Shield was removed from free-pi-cli. API keys, private keys and seed phrases are no longer hidden before being sent to the model, and saved sessions that contain them are sent as-is when resumed. Remove "secretShield": true from ~/.free-pi/config.json if present; /secret-shield is no longer a command.';

/** Slash commands removed from this fork; never forward them to the model as literal prompt text. */
export const REMOVED_SLASH_COMMANDS: ReadonlySet<string> = new Set([
  "update",
  "whats-new",
  "feedback",
  "bug",
  "import",
  "share",
  "redeem",
  "buy-credits",
  "todos",
  "undo",
  "connect",
  "goal",
  "invite",
  "referrals",
  "gift",
  "dashboard",
  "tos",
  "privacy-policy",
  "copy-code",
]);
export function removedSlashCommandMessage(name: string): string {
  return `/${name} was removed from free-pi-cli.`;
}

export const SECRET_SHIELD_REMOVED_COMMAND_MESSAGE =
  'Secret Shield was removed from free-pi-cli: nothing masks API keys, private keys or seed phrases before sending them to the model anymore. Remove "secretShield": true from ~/.free-pi/config.json if present.';

/** One-time startup warning for migrated Secret Shield users, or undefined when nothing to report. */
export function secretShieldRemovalNotice(agentDir: string, configPath: string = getConfigPath()): string | undefined {
  const configuredOn = readSecretShield(configPath) === true;
  const vaultExists = existsSync(join(agentDir, "secret-vault.json"));
  if (!configuredOn && !vaultExists) return undefined;
  const markerPath = join(agentDir, "secret-shield-removed-warned");
  if (existsSync(markerPath)) return undefined;
  try {
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(markerPath, "1\n");
  } catch {
    // Best effort: if the marker cannot be written, warn on the next start too.
  }
  return SECRET_SHIELD_REMOVED_NOTICE;
}
