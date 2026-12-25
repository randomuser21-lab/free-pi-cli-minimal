import { dirname, join } from "node:path";
import { openBrowser } from "./browser";
import { HELP_TEXT, parseCliArgs, versionLine } from "./cli-args";
import { clearJwt, loadCredentials } from "./credentials";
import { resolveBaseUrl } from "./env";
import { startGravityPixel } from "./gravity-pixel";
import { runLogout } from "./logout";
import { ensureManagedToolsBinaries } from "./managed-tools";
import { runFreePiMcp } from "./mcp-command";
import { getCredentialsPath, getFreePiAgentDir } from "./paths";
import type { LaunchOptions } from "./pi-launch";
import { promptConsentInteractive } from "./prompt";
import { run } from "./run";
import { checkClientVersion } from "./update-check";

async function main(): Promise<void> {
  // Sessions, transcripts, sidecars and credential files hold private conversation data:
  // make every file/directory created by the CLI or SDK private by default.
  process.umask(0o077);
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
      gravityDir: join(dirname(agentDir), "gravity"),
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
  // pi's SDK reads PI_CODING_AGENT_DIR when its modules load to pick its bin/ dir (rg/fd),
  // settings and session store. Set it before run() dynamically imports pi-launch so managed
  // tools live in ~/.free-pi/agent/bin, never ~/.pi/agent/bin, and grep/find skip PATH probes.
  process.env.PI_CODING_AGENT_DIR = agentDir;
  ensureManagedToolsBinaries(agentDir);
  const code = await run({
    baseUrl,
    agentDir,
    credentialsPath: getCredentialsPath(agentDir),
    promptConsent: promptConsentInteractive,
    openBrowser,
    sleep: (ms, signal) =>
      new Promise((resolve) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const done = () => {
          if (timer) clearTimeout(timer);
          signal?.removeEventListener("abort", done);
          resolve();
        };
        timer = setTimeout(done, ms);
        signal?.addEventListener("abort", done, { once: true });
      }),
    // Defer the SDK-heavy pi launch module until the TUI is actually started: logout,
    // mcp, consent, sign-in and update checks stay light (no pi-coding-agent import).
    launchPi: async (opts: LaunchOptions) => {
      ensureManagedToolsBinaries(opts.agentDir);
      return (await import("./pi-launch")).launchPi(opts);
    },
    preloadPi: () => import("./pi-launch"),
    log: (message) => console.log(message),
    checkClientVersion: (baseUrl, cliVersion, jwt) => checkClientVersion(baseUrl, cliVersion, fetch, jwt),
    // Defer the Gravity SDK load until the first /ads/next request (after the TUI has started).
    startGravityPixel: (jwt) => {
      if (!process.stdout.isTTY || process.env.CI) return undefined;
      return startGravityPixel(jwt, join(dirname(agentDir), "gravity"), process.env, undefined, { defer: true });
    },
  });
  process.exit(code);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
