export function userArgv(argv: readonly string[]): readonly string[] {
  // process.argv[0] is the runtime: node, node.exe, bun, with / or \\ separators.
  if (/(^|[\\/])(node|bun)(\.exe)?$/i.test(argv[0] ?? "")) return argv.slice(2);
  return argv;
}

export interface ResumeFlags {
  session?: string;
  sessionError?: string;
  continueLast: boolean;
  startNew: boolean;
  hasPrompt: boolean;
}

/**
 * Startup flags that skip or force resume. `--session` is the existing
 * resume path; `-c`/`--continue`/`--resume` take the latest session in this
 * folder; `--new` starts fresh. A leftover positional is treated as a
 * prompt and skips any startup offer.
 */
export function parseResumeFlags(argv: readonly string[]): ResumeFlags {
  const args = userArgv(argv);
  let session: string | undefined;
  let sessionError: string | undefined;
  let continueLast = false;
  let startNew = false;
  let hasPrompt = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (arg === "--session") {
      const value = args[i + 1];
      if (!value || value.startsWith("--")) {
        sessionError = "Missing value for --session";
      } else {
        session = value;
        i += 1;
      }
      continue;
    }
    if (arg.startsWith("--session=")) {
      const value = arg.slice("--session=".length);
      if (!value) sessionError = "Missing value for --session";
      else session = value;
      continue;
    }
    if (arg === "-c" || arg === "--continue" || arg === "--resume") {
      continueLast = true;
      continue;
    }
    if (arg === "--new") {
      startNew = true;
      continue;
    }
    if (arg === "--import") {
      if (args[i + 1] === "claude" || args[i + 1] === "codex" || args[i + 1] === "opencode") i += 1;
      continue;
    }
    if (arg === "--ref" || arg === "--src" || arg === "--model") {
      if (args[i + 1] && !String(args[i + 1]).startsWith("--")) i += 1;
      continue;
    }
    if (arg.startsWith("--ref=") || arg.startsWith("--src=") || arg.startsWith("--model=")) continue;
    if (!arg.startsWith("-")) hasPrompt = true;
  }

  return { session, sessionError, continueLast, startNew, hasPrompt };
}
