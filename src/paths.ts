import { homedir } from "node:os";
import { join } from "node:path";

// Fully separate from pi's own `~/.pi/agent` so an existing pi install (and
// its credentials/settings/sessions) is never touched by free-pi-cli.
const FREE_PI_DIR_NAME = ".free-pi";

export function getFreePiAgentDir(): string {
  return join(homedir(), FREE_PI_DIR_NAME, "agent");
}

export function getCredentialsPath(agentDir: string = getFreePiAgentDir()): string {
  return join(agentDir, "credentials.json");
}

/** The opt-out config file, `~/.free-pi/config.json`. Written only by writeSpendBonusCredits (cli-config.ts). */
export function getConfigPath(): string {
  return join(homedir(), FREE_PI_DIR_NAME, "config.json");
}

/** How tool calls are shown (/tools): compact, full or hidden. */
export function getToolModePath(agentDir: string = getFreePiAgentDir()): string {
  return join(agentDir, "tools-mode");
}

