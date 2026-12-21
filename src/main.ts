import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { openBrowser } from "./browser";
import { prepareStartupImport, startupImportHint } from "./import-handoff";
import { readOneKeypress } from "./keypress";
import { HELP_TEXT, parseCliArgs, versionLine } from "./cli-args";
import { clearJwt, loadCredentials } from "./credentials";
import { resolveBaseUrl } from "./env";
import { runLogout } from "./logout";
import { runFreePiMcp } from "./mcp-command";
import { getCredentialsPath, getFreePiAgentDir } from "./paths";
import { startGravityPixel } from "./gravity-pixel";
import { launchPi } from "./pi-launch";
import { promptConsentInteractive } from "./prompt";
import { run } from "./run";
import { checkClientVersion } from "./update-check";

async function main(): Promise<void> {
  // Commands dispatch before run(), without starting interactive onboarding.
  const command = parseCliArgs(process.argv.slice(2));
  if (command.kind === "version") {
    console.log(versionLine());
    process.exit(0);
  }
  if (command.kind === "help") {
    console.log(HELP_TEXT);
    process.exit(0);
  }
  if (command.kind === "unknown") {
    console.error(`free-pi-cli: unknown argument "${command.arg}"\n\n${HELP_TEXT}`);
    process.exit(2);
  }
  const agentDir = getFreePiAgentDir();
  if (command.kind === "logout") {
    const { code: logoutCode } = await runLogout({
      credentialsPath: getCredentialsPath(agentDir),
      baseUrl: resolveBaseUrl(),
      loadCredentials,
      clearJwt,
      log: (message) => console.log(message),
    });
    process.exit(logoutCode);
  }

  if (command.kind === "mcp") {
    const mcpCode = await runFreePiMcp(command.args, {
      cwd: process.cwd(),
      agentDir,
      log: (line) => console.log(line),
      error: (line) => console.error(line),
    });
    process.exit(mcpCode);
  }

  const baseUrl = resolveBaseUrl();
  const code = await run({
    baseUrl,
    prepareImport: ({ source, jwt, model }) =>
      prepareStartupImport({
        cwd: process.cwd(),
        home: homedir(),
        baseUrl,
        jwt,
        model,
        source,
        log: (message) => console.log(message),
        askKey: (prompt) => readOneKeypress(prompt),
      }),
    importHint: (latestFreePi) => startupImportHint({ cwd: process.cwd(), home: homedir(), now: new Date(), latestFreePi }),
    agentDir,
    credentialsPath: getCredentialsPath(agentDir),
    promptConsent: promptConsentInteractive,
    openBrowser,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    launchPi,
    log: (message) => console.log(message),
    checkClientVersion: (baseUrl, cliVersion, jwt) => checkClientVersion(baseUrl, cliVersion, fetch, jwt),
    startGravityPixel: (jwt) => startGravityPixel(jwt, join(dirname(agentDir), "gravity")),
  });
  process.exit(code);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
