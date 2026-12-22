// Models sometimes call bash with `cmd` or read with `file`/`file_path`, which
// pi rejects as a validation error and costs a wasted turn. Re-register those
// two built-ins (same definitions, same names) with a prepareArguments that
// renames the alias when the real key is missing. Nothing else changes.
//
// cwd: the built-in tools run in `ctx.cwd || cwd` (pi bash.js:174, read.js:73),
// so the session's cwd wins; the process cwd is only pi's own fallback.
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createBashToolDefinition,
  createFindToolDefinition,
  createGrepToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  type ExtensionAPI,
  getShellConfig,
  type InlineExtension,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  BG_LIST_TOOL_NAME,
  BG_OUTPUT_TOOL_NAME,
  BG_STOP_TOOL_NAME,
  BgShellManager,
  type BgShellManagerOptions,
  buildShellEnv,
  registerBackgroundShellToolsAndCommands,
} from "./bg-shell";
import { type FastGrepParams, fastGrepExecute } from "./fast-grep";
import { type FastFindParams, fffGlob, fffGrep } from "./fff-search";
import { rtkEnabled } from "./rtk";
import { fastWriteRenderCall } from "./tool-render-perf";

/** Rename the first present alias to `key`, only when `key` is absent. */
export function aliasArgs(input: unknown, key: string, aliases: string[]): unknown {
  if (!input || typeof input !== "object" || key in input) return input;
  const args = input as Record<string, unknown>;
  const alias = aliases.find((a) => a in args);
  if (!alias) return input;
  const { [alias]: value, ...rest } = args;
  return { ...rest, [key]: value };
}

/**
 * Expand ~ and file:// URLs in shellPath, matching pi's settings behavior.
 */
export function normalizeShellPath(input: string, home: string = homedir()): string {
  const p = input;
  if (p === "~") return home;
  if (p.startsWith("~/")) return join(home, p.slice(2));
  if (/^file:\/\//.test(p)) return fileURLToPath(p);
  return p;
}

const BASH_BG_PARAMS = Type.Object({
  command: Type.String({ description: "Shell command to execute" }),
  timeout: Type.Optional(Type.Number({ description: "Timeout in seconds (optional, no default timeout)" })),
  background: Type.Optional(
    Type.Boolean({
      description:
        "Run the command in the background and return a job_id immediately instead of waiting for exit. Inspect with bg_output or stop with bg_stop.",
    }),
  ),
});

export interface ToolAliasesOptions {
  /** Enable background shell support (bash `background: true`, bg_output/bg_stop/bg_list, /jobs). Default: true. */
  background?: boolean;
  /** Optional configuration/test overrides for BgShellManager. */
  bgOptions?: BgShellManagerOptions;
}

export function createToolAliasesExtension(opts: ToolAliasesOptions = {}): InlineExtension {
  const backgroundEnabled = opts.background !== false;
  return {
    name: "free-pi-tool-aliases",
    factory: (pi: ExtensionAPI) => {
      const cwd = process.cwd();
      const bgManager = backgroundEnabled ? new BgShellManager(opts.bgOptions) : undefined;
      const bgUi = bgManager ? registerBackgroundShellToolsAndCommands(pi, bgManager) : undefined;
      const bash = createBashToolDefinition(cwd);
      const read = createReadToolDefinition(cwd);
      const write = createWriteToolDefinition(cwd);
      const grep = createGrepToolDefinition(cwd);
      const find = createFindToolDefinition(cwd);
      const baseDescription = bash.description;
      const bgDescription = backgroundEnabled
        ? `${baseDescription} Set background: true for long-running commands (servers, watchers) to return a job_id immediately instead of waiting.`
        : baseDescription;
      const rtkGuidelines = rtkEnabled()
        ? [
            "Some bash output is filtered/condensed by RTK; prefix a command with RTK_DISABLED=1 to see its raw output. Background commands are never rewritten.",
          ]
        : [];
      const bgGuidelines = backgroundEnabled
        ? [
            ...(bash.promptGuidelines ?? []),
            ...rtkGuidelines,
            `For long-running servers or watchers that do not exit on their own, pass background: true instead of letting the command hang or time out; inspect output with ${BG_OUTPUT_TOOL_NAME} and stop with ${BG_STOP_TOOL_NAME}.`,
          ]
        : [...(bash.promptGuidelines ?? []), ...rtkGuidelines];
      // pi builds its own bash/read from session settings (agent-session.js
      // _buildRuntime). Settings are not readable while a factory loads
      // (getSettings throws until the runner binds it), so build the real tool
      // inside execute, from the settings at that moment.
      pi.registerTool({
        ...bash,
        description: bgDescription,
        promptSnippet: bash.promptSnippet,
        promptGuidelines: bgGuidelines,
        ...(backgroundEnabled ? { parameters: BASH_BG_PARAMS } : {}),
        prepareArguments: (a) =>
          aliasArgs(bash.prepareArguments ? bash.prepareArguments(a) : a, "command", ["cmd"]) as never,
        execute: async (id, params, signal, onUpdate, ctx) => {
          const s = pi.getSettings();
          const shellPath = s.shellPath ? normalizeShellPath(s.shellPath) : s.shellPath;
          const runInBackground = Boolean((params as { background?: unknown })?.background);
          if (runInBackground) {
            if (!bgManager) throw new Error("Background shell execution is not enabled in this session.");
            if (signal?.aborted) throw new Error("aborted");
            const resolvedCommand = s.shellCommandPrefix
              ? `${s.shellCommandPrefix}\n${params.command}`
              : params.command;
            const runCwd = ctx?.cwd || cwd;
            const baseEnv = buildShellEnv(ctx);
            const shCfg = getShellConfig(shellPath) as { shell: string; args: string[]; commandTransport?: string };
            const executable = shCfg.shell;
            let args: string[];
            let stdinText: string | undefined;
            if (shCfg.commandTransport === "stdin") {
              args = shCfg.args;
              stdinText = resolvedCommand;
            } else {
              args = [...shCfg.args, resolvedCommand];
            }
            if (ctx) bgUi?.setContext(ctx);
            const job = await bgManager.start({
              displayCommand: params.command,
              executable,
              args,
              stdinText,
              cwd: runCwd,
              env: baseEnv,
              timeoutSeconds: params.timeout,
            });
            return {
              content: [
                {
                  type: "text",
                  text: `Started background job ${job.id}${job.pid ? ` (pid ${job.pid})` : ""}: ${params.command}\nUse ${BG_OUTPUT_TOOL_NAME} with job_id "${job.id}" to read output, ${BG_STOP_TOOL_NAME} to stop it, or ${BG_LIST_TOOL_NAME} to list jobs.`,
                },
              ],
              details: {
                jobId: job.id,
                pid: job.pid,
                command: params.command,
                status: job.status,
                background: true,
              },
              structuredContent: {
                job_id: job.id,
                pid: job.pid ?? 0,
                status: job.status,
                command: params.command,
              },
            } as never;
          }
          return createBashToolDefinition(cwd, {
            commandPrefix: s.shellCommandPrefix,
            shellPath,
          }).execute(id, params, signal, onUpdate, ctx);
        },
      });
      pi.registerTool({
        ...read,
        prepareArguments: (a) =>
          aliasArgs(read.prepareArguments ? read.prepareArguments(a) : a, "path", ["file", "file_path"]) as never,
        execute: (...args) =>
          createReadToolDefinition(cwd, { autoResizeImages: pi.getSettings().images?.autoResize ?? true }).execute(
            ...args,
          ),
      });
      pi.registerTool({
        ...write,
        renderCall: fastWriteRenderCall as never,
      });
      pi.registerTool({
        ...grep,
        execute: async (id, params, signal, onUpdate, ctx) => {
          const fff = await fffGrep(cwd, params as FastGrepParams, signal, ctx);
          if (fff) return fff as unknown as Awaited<ReturnType<typeof grep.execute>>;
          return fastGrepExecute(cwd, params as FastGrepParams, signal, ctx, () =>
            grep.execute(id, params, signal, onUpdate, ctx),
          ) as ReturnType<typeof grep.execute>;
        },
      });
      pi.registerTool({
        ...find,
        execute: async (id, params, signal, onUpdate, ctx) => {
          const fff = await fffGlob(cwd, params as FastFindParams, signal, ctx);
          if (fff) return fff as unknown as Awaited<ReturnType<typeof find.execute>>;
          return find.execute(id, params, signal, onUpdate, ctx);
        },
      });
    },
  };
}
