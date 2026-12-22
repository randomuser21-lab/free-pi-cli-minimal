// Replaces pi's built-in startup header (hidden via quietStartup, see
// pi-launch.ts) with a one-line free-pi header. The command list lives behind
// /help (registered here). A plain object component (render/invalidate),
// no @earendil-works/pi-tui dependency — same structural-typing approach as
// packages/pi-ads/src/style.ts.

import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { ExtensionAPI, InlineExtension } from "@earendil-works/pi-coding-agent";
import { Text, visibleWidth } from "@earendil-works/pi-tui";
import { THINKING_LABEL } from "./thinking-fold";
import { registerToolView, shortPath } from "./tool-view";
import { CLI_VERSION } from "./version";

/** Structural subset of pi's `Theme` class actually used for styling. */
export interface ThemeLike {
  fg(color: string, text: string): string;
  bold(text: string): string;
}

type CommandRow = { name: string; description: string };

const NAME_COLUMN = 22; // longest name (20) + 2 spaces gap

/** The server puts this label on the free models' picker names (only while it serves them); the active model's label decides the header line. */
export const FREE_LABEL = "Free Unlimited: limited time";

export const STARTUP_NOTES_WIDGET = "freepi-startup-notes";

export const COMPACTION_NOTE =
  "◇ Long conversation: earlier steps were summarized to keep replies fast. Some models summarize sooner than others.";

/** Text for /help, grouped into scannable sections. */
export function helpLines(registered: ReadonlyArray<{ name: string; description?: string }> = []): string[] {
  const sections: Array<{ title: string; rows: CommandRow[] }> = [
    {
      title: "Core",
      rows: [
        { name: "/model", description: "switch models (\ud83d\udd25 = free, no credits)" },
        { name: "/tools", description: "tool calls: compact (default), full, or hidden" },
        { name: "/new", description: "start a new session" },
        { name: "/clear", description: "clear the conversation and start a new session" },
        { name: "/resume", description: "resume a different session" },
        { name: "/compact", description: "summarize the conversation to free up room" },
        { name: "/btw", description: "ask a side question without adding it to history" },
        { name: "/help", description: "show this list" },
        { name: "/quit", description: "quit Freepi" },
      ],
    },
    {
      title: "Account & Credits",
      rows: [
        { name: "/login", description: "sign in on freepi.ai for a free daily allowance" },
        { name: "/logout", description: "sign out" },
        { name: "/usage", description: "show your allowance and credits" },
        { name: "/close-other-session", description: "free a stuck session on another machine" },
      ],
    },
    {
      title: "Shell & Other",
      rows: [
        { name: "!<command>", description: "run a shell command in this folder and share its output with the model" },
        { name: "!!<command>", description: "run a shell command without sending its output to the model" },
        { name: "/jobs", description: "list, inspect, or stop background shell jobs" },
      ],
    },
  ];

  const seen = new Set(sections.flatMap((s) => s.rows.map((r) => r.name)));
  const extra: CommandRow[] = [];
  for (const c of registered) {
    const name = c.name.startsWith("/") ? c.name : `/${c.name}`;
    if (!seen.has(name)) {
      seen.add(name);
      extra.push({ name, description: c.description ?? "" });
    }
  }
  if (extra.length > 0) sections.push({ title: "More", rows: extra });

  const formatRow = ({ name, description }: CommandRow) =>
    (name.length >= NAME_COLUMN ? `${name} ` : name.padEnd(NAME_COLUMN, " ")) + description;
  const out: string[] = [];
  for (let i = 0; i < sections.length; i++) {
    const s = sections[i]!;
    if (i > 0) out.push("");
    out.push(s.title);
    for (const r of s.rows) out.push(formatRow(r));
  }
  return out;
}

/** "Particle · 🔥 Free Unlimited: limited time" -> "Particle"; undefined for a model that is not free. */
export function freeModelBase(pickerName: string | undefined): string | undefined {
  if (!pickerName?.includes(FREE_LABEL)) return undefined;
  return pickerName.split(" · ")[0]!.trim() || undefined;
}

function truncate(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return "";
  if (visibleWidth(text) <= maxWidth) return text;
  if (maxWidth <= 1) return "…".slice(0, maxWidth);
  const parts = [...graphemes.segment(text)].map((g) => g.segment);
  let out = "";
  let used = 0;
  for (const part of parts) {
    const w = visibleWidth(part);
    if (used + w > maxWidth - 1) break;
    out += part;
    used += w;
  }
  return `${out}…`;
}

/**
 * One-line header: `›π free-pi v0.6.15 · 🔥 Particle · Free Unlimited: limited time`, or
 * `›π free-pi v0.6.15 · Claude Haiku 5.5` for a model that is not free. `width` is applied
 * to the plain text before styling; a line that does not fit is shown dim and truncated.
 */
export function headerLines(
  theme: ThemeLike,
  modelName: string,
  width: number = Number.POSITIVE_INFINITY,
  version: string = CLI_VERSION,
  /** The folder and git branch ("~/proj (main)"), shown dim under the title. */
  place?: string,
): string[] {
  const inner = width - 1; // one column is reserved for the left margin added below
  const free = freeModelBase(modelName);
  const mark = "›π";
  const head = `${mark} Freepi v${version} · `;
  const plain = free ? `${head}🔥 ${free} · ${FREE_LABEL}` : `${head}${modelName}`;
  const line =
    visibleWidth(plain) > inner
      ? theme.fg("dim", truncate(plain, inner))
      : `${theme.fg("accent", mark)}${plain.slice(mark.length)}`.replace(
          FREE_LABEL,
          free ? theme.fg("warning", FREE_LABEL) : FREE_LABEL,
        );
  const lines = [line];
  // A long folder keeps its end (the project and branch), not its start.
  if (place && inner > 0) lines.push(theme.fg("dim", fitTail(place, inner)));
  // pi indents its own header and widget lines by one column; match it.
  return lines.map((l) => (l === "" ? l : ` ${l}`));
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** `text` cut to `cols` terminal columns from the left ("…/app (main)"), by whole characters; control characters become "?". */
export function fitTail(text: string, cols: number): string {
  const clean = text.replace(/[\x00-\x1f\x7f-\x9f]/g, "?");
  if (visibleWidth(clean) <= cols) return clean;
  const parts = [...graphemes.segment(clean)].map((g) => g.segment);
  let out = "";
  let w = 1; // the ellipsis
  for (let i = parts.length - 1; i >= 0; i--) {
    const pw = visibleWidth(parts[i]!);
    if (w + pw > cols) break;
    out = parts[i]! + out;
    w += pw;
  }
  return cols >= 1 ? `…${out}` : "";
}

/** The checked-out branch for `cwd`, read from .git/HEAD (no git process); undefined outside a repo or on a detached HEAD. */
// ponytail: a bare repository nested inside a checkout is not detected (the walk looks for .git only); it shows the outer branch.
export function gitBranch(cwd: string): string | undefined {
  try {
    for (let dir = resolve(cwd); ; dir = dirname(dir)) {
      const dotGit = join(dir, ".git");
      let st: ReturnType<typeof statSync> | undefined;
      try {
        st = statSync(dotGit);
      } catch {
        st = undefined;
      }
      if (st) {
        // A linked worktree or submodule has a .git file pointing at the real git dir. Read regular files only (a FIFO would block).
        const pointer = st.isFile() ? /^gitdir: (.+)$/m.exec(readFileSync(dotGit, "utf8"))?.[1]?.trim() : undefined;
        const gitDir = st.isDirectory() ? dotGit : pointer ? resolve(dir, pointer) : undefined;
        if (!gitDir || !statSync(join(gitDir, "HEAD")).isFile()) return undefined;
        const branch = /^ref: refs\/heads\/(.+)$/m.exec(readFileSync(join(gitDir, "HEAD"), "utf8"))?.[1]?.trim();
        // Reftable repositories keep a placeholder HEAD; the real branch is elsewhere.
        return branch === ".invalid" ? undefined : branch;
      }
      if (dirname(dir) === dir) return undefined;
    }
  } catch {
    return undefined;
  }
}

/** "~/develop/app (main)": the folder, home shortened to ~, then the branch when there is one. */
export function placeLine(cwd: string, branch: string | undefined, home: string = homedir()): string {
  const folder = shortPath(cwd, home);
  return branch ? `${folder} (${branch})` : folder;
}

export interface CreateHeaderExtensionOptions {
  modelName: string;
  /** Where /tools remembers its choice. Absent: tool rendering is left to pi. */
  toolModePath?: string;
  /** Startup results shown once, as one info notification, on the first session start. */
  startupNotes?: string[];
  /** Picker names by model id, so the title follows the session's active model (a resumed session may not be on the first listed one). */
  modelNameFor?: (id: string, provider?: string) => string | undefined;
}

/** Registers the `free-pi-header` inline extension: the header, /help, and the compaction note. */
export function createHeaderExtension(opts: CreateHeaderExtensionOptions): InlineExtension {
  // Launch-scoped one-shot state: Pi re-runs `factory` on `/new`, so keeping this here
  // guarantees the startup notes fire at most once per CLI launch.
  let notes = opts.startupNotes;

  return {
    name: "free-pi-header",
    factory(pi: ExtensionAPI) {
      if (opts.toolModePath) registerToolView(pi, opts.toolModePath);
      pi.registerCommand("help", {
        description: "List every Freepi command.",
        handler: async (_args, ctx) =>
          ctx.ui.notify(helpLines(pi.getCommands().filter((c) => c.source === "extension")).join("\n"), "info"),
      });
      // Auto-compaction only; a manual /compact was the user's own request.
      let noteTimer: ReturnType<typeof setTimeout> | undefined;
      let shutdown = false;
      pi.on("session_compact", (event, ctx) => {
        // pi rebuilds the chat when compaction ends, which would erase a note printed now; print just after.
        if (event.reason === "manual") return;
        clearTimeout(noteTimer);
        noteTimer = setTimeout(() => {
          if (shutdown) return;
          try {
            ctx.ui.notify(COMPACTION_NOTE, "info");
          } catch {
            // Session was disposed before the deferred note fired.
          }
        }, 250);
      });
      pi.on("session_shutdown", () => {
        shutdown = true;
        clearTimeout(noteTimer);
      });
      pi.on("agent_start", (_e, ctx) => {
        ctx.ui.setWidget(STARTUP_NOTES_WIDGET, undefined);
      });
      let place: string | undefined;
      let headerCwd: string | undefined;
      const refreshPlace = (cwd: unknown) => {
        headerCwd = typeof cwd === "string" ? cwd : headerCwd;
        place = headerCwd ? placeLine(headerCwd, gitBranch(headerCwd)) : undefined;
      };
      // Refresh branch on turn_end (reading .git/HEAD is a tiny file read, no subprocess) so a mid-session
      // `git checkout` or `git switch` updates the header immediately.
      pi.on("turn_end", (_event, ctx) => refreshPlace(ctx.cwd));
      pi.on("session_start", (_event, ctx) => {
        clearTimeout(noteTimer);
        if (notes?.length) {
          const text = notes.map((n) => n.replace(/^\n+|\n+$/g, "")).join("\n");
          notes = undefined;
          // A widget, not a notification: the next notify (/help, a model switch) would replace a notification.
          // It stays above the ad until the first prompt.
          ctx.ui.setWidget(
            STARTUP_NOTES_WIDGET,
            (_tui: unknown, theme: ThemeLike) => new Text(theme.fg("dim", text), 1, 0),
          );
        }
        // pi resets this label whenever it resets extension UI, so set it each session.
        ctx.ui.setHiddenThinkingLabel(THINKING_LABEL);
        refreshPlace(ctx.cwd);
        ctx.ui.setHeader((_tui: unknown, theme: ThemeLike) => ({
          render(width: number): string[] {
            // The ACTIVE model decides: a resumed session on another model must not say it is free.
            const active = ctx.model?.id;
            // A model on the user's own key has its own title; it must not fall back to the startup (free) model's name.
            const titled = active ? opts.modelNameFor?.(active, ctx.model?.provider) : undefined;
            // A model on the user's own key has its own title; it must not fall back to the startup (free) model's name.
            const name =
              titled ?? (active ? ((ctx.model as { name?: string } | undefined)?.name ?? active) : opts.modelName);
            return headerLines(theme, name, width, CLI_VERSION, place);
          },
          invalidate(): void {},
        }));
      });
    },
  };
}
