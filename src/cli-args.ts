// Pure argv parsing for the local commands (help / version / logout / mcp) and the
// `--session <id>` resume flag (and the `--device-login` run flag), extracted from index.ts (untestable: main() runs on import) as a test seam.
//
// Privacy note, same invariant as run()'s decline path: the commands parsed
// here print or touch local files and exit, never reading the session for a
// turn. The one server call is `logout` POSTing /auth/logout-all with the
// stored token to revoke the sign-in before deleting it — and `mcp` reads
// and writes mcp.json and connects only to the MCP servers the user names.
// --session is not one of them: it maps to { kind: "run" } (the id is validated
// in run.ts). Only { kind: "run" } proceeds into the consent-gated flow.
import { HELP_TEXT, versionLine } from "./cli-text";

export { HELP_TEXT, versionLine };

type CliCommand =
  | { kind: "run" }
  | { kind: "help" }
  | { kind: "version" }
  | { kind: "logout" }
  | { kind: "mcp"; args: string[] }
  | { kind: "unknown"; arg: string };

/**
 * argv is process.argv.slice(2). Anything unrecognized — including trailing
 * args after a valid command — is { kind: "unknown" } so index.ts can show
 * help and exit nonzero, rather than silently ignoring input the way the
 * arg-less CLI used to (a typo'd `free-pi-cli loguot` must not quietly start
 * a full agent session and burn ad-funded tokens).
 */
export function parseCliArgs(argv: readonly string[]): CliCommand {
  const [first, ...rest] = argv;
  if (first === undefined) return { kind: "run" };

  // Everything after `mcp` belongs to pi's mcp command, so pass it through untouched.
  if (first === "mcp") return { kind: "mcp", args: rest };

  let kind: "help" | "version" | "logout";
  if (first === "--help" || first === "-h" || first === "help") kind = "help";
  else if (first === "--version" || first === "-v") kind = "version";
  else if (first === "logout") kind = "logout";
  else {
    // --session / -c / --continue / --resume / --new / --model are run flags.
    // Anything else is unknown so a typo cannot start a token-burning session.
    let i = 0;
    while (i < argv.length) {
      const arg = argv[i] as string;
      if (arg === "--") {
        i += 1;
        if (i < argv.length) return { kind: "unknown", arg: argv[i] as string };
        continue;
      }
      if (arg === "-p" || arg === "--print") return { kind: "run" };
      if (arg === "-c" || arg === "--continue" || arg === "--resume" || arg === "--new" || arg === "--device-login") {
        i += 1;
        continue;
      }
      if (arg === "--session" || arg === "--model") {
        i += 1;
        if (argv[i] && !String(argv[i]).startsWith("-")) i += 1;
        continue;
      }
      if (arg.startsWith("--session=") || arg.startsWith("--model=")) {
        i += 1;
        continue;
      }
      return { kind: "unknown", arg };
    }
    return { kind: "run" };
  }

  if (rest.length > 0) return { kind: "unknown", arg: rest[0] as string };
  return { kind };
}

/** `--model <id>` or `--model=<id>`: start on this model (run.ts checks it against the served catalog). A flag with no id is still "requested". */
export function parseModelFlag(argv: readonly string[]): { requested: boolean; id: string | undefined } {
  let requested = false;
  let id: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (arg === "--") break;
    if (arg === "--model") {
      requested = true;
      const next = argv[i + 1];
      if (next && !next.startsWith("-")) {
        id = next;
        i += 1;
      } else {
        id = undefined;
      }
    } else if (arg.startsWith("--model=")) {
      requested = true;
      id = arg.slice("--model=".length) || undefined;
    }
  }
  return { requested, id };
}
