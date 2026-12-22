// `free-pi-cli mcp add|remove|list|login|logout`: pi's own `pi mcp` command,
// pointed at free-pi's agent directory (~/.free-pi/agent/mcp.json) and
// rebranded. Purely local: it reads and writes mcp.json and talks
// only to the MCP servers the user names, never to the free-pi server.
//
// pi keeps the implementation in dist/extensions/mcp/cli.js. That file is not
// in the package `exports` map, so a bare specifier cannot reach it; the map
// does not apply to a file URL, so we resolve the package entry
// (dist/index.js) and import the file beside it. pi is pinned to an exact
// version, and mcp-command.test.ts fails if a pi upgrade moves the file.
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

type RunMcpCommand = (
  args: string[],
  options: { cwd: string; agentDir: string; log: (line: string) => void; error: (line: string) => void },
) => Promise<number>;

export interface McpCommandDeps {
  cwd: string;
  agentDir: string;
  log: (line: string) => void;
  error: (line: string) => void;
  /** Test seam: load pi's runMcpCommand from somewhere else. */
  loadRunner?: () => Promise<RunMcpCommand>;
}

/** Where pi's `mcp` command module lives, beside the package entry. */
export function piMcpCliPath(): string {
  return join(
    dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))),
    "extensions",
    "mcp",
    "cli.js",
  );
}

const MCP_UNAVAILABLE = "free-pi-cli mcp isn't available in this install. Reinstall free-pi-cli.";

async function loadPiRunner(): Promise<RunMcpCommand> {
  try {
    const mod = (await import("./mcp-cli")) as { runMcpCommand?: RunMcpCommand };
    if (typeof mod.runMcpCommand === "function") return mod.runMcpCommand;
  } catch {
    // Fall back to pi's on-disk module (Node/npm install, or a custom runtime layout).
  }
  const path = piMcpCliPath();
  if (!existsSync(path)) {
    throw new Error(MCP_UNAVAILABLE);
  }
  const mod = (await import(pathToFileURL(path).href)) as { runMcpCommand?: RunMcpCommand };
  if (typeof mod.runMcpCommand !== "function") {
    throw new Error(MCP_UNAVAILABLE);
  }
  return mod.runMcpCommand;
}

async function loadMcpRuntime(): Promise<{
  McpServerConnection: { prototype: { oauthSettings(): { clientName?: string; clientRegistration?: string } } };
}> {
  try {
    // Static re-export from the bundled MCP CLI chunk: works in the compiled binary too.
    const bundled = (await import("./mcp-cli")) as {
      McpServerConnection?: {
        prototype: { oauthSettings(): { clientName?: string; clientRegistration?: string } };
      };
    };
    if (bundled.McpServerConnection) return { McpServerConnection: bundled.McpServerConnection };
  } catch {
    // Fall through to the on-disk runtime for custom installs.
  }
  const path = join(dirname(piMcpCliPath()), "runtime.js");
  return (await import(pathToFileURL(path).href)) as never;
}

/** Sign-in pages show the app name the client registers with ("pi" by default). A name set in mcp.json still wins. */
export async function brandMcpSignIn(): Promise<void> {
  try {
    const { McpServerConnection } = await loadMcpRuntime();
    const proto = McpServerConnection.prototype as typeof McpServerConnection.prototype & { branded?: boolean };
    if (proto.branded) return;
    const orig = proto.oauthSettings;
    proto.oauthSettings = function () {
      const s = orig.call(this);
      // cimd points at pi.dev-hosted client metadata; use dynamic client registration under Freepi's name instead.
      const next = s.clientRegistration === "cimd" ? { ...s, clientRegistration: "dcr" } : s;
      return { ...next, clientName: next.clientName ?? "Freepi" };
    };
    proto.branded = true;
  } catch {
    // Only the name on the sign-in page changes; signing in must still work.
  }
}

/**
 * pi prints `pi mcp ...` (APP_NAME), `~/.pi/agent/mcp.json` and "Start pi in
 * the project" — none of which a free-pi-cli user has. Project-level `.pi/mcp.json`
 * is a real path and stays. Chalk only wraps whole phrases, so plain text
 * matching is enough.
 */
export function brandMcpLine(line: string): string {
  return line
    .replace(/\bpi (?=mcp\b)/g, "free-pi-cli ")
    .replace(/~\/\.pi\/agent\b/g, "~/.free-pi/agent")
    .replace(/\b([Ss]tart) pi\b/g, "$1 free-pi-cli");
}

/** Runs the command and returns its exit code. Never throws. */
export async function runFreePiMcp(args: string[], deps: McpCommandDeps): Promise<number> {
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const jsonOutput = args.includes("--json");
  const render = (line: string) => (jsonOutput ? line : brandMcpLine(line));
  try {
    // pi's default OAuth store and log read the agent dir through this env var; set it before loading any pi module.
    process.env.PI_CODING_AGENT_DIR = deps.agentDir;
    const command = args[0];
    const isHelp = command === undefined || command === "help" || command === "--help" || command === "-h";
    if (!isHelp) await brandMcpSignIn();
    const run = await (deps.loadRunner ?? loadPiRunner)();
    return await run(args, {
      cwd: deps.cwd,
      agentDir: deps.agentDir,
      log: (line) => deps.log(render(line)),
      error: (line) => deps.error(render(line)),
    });
  } catch (err) {
    const msg = (err instanceof Error ? err.message : String(err)).split("\n    at ")[0];
    deps.error(msg === MCP_UNAVAILABLE ? msg : `free-pi-cli mcp failed: ${msg}`);
    return 1;
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  }
}
