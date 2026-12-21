// Fast full/expanded renderer for the write tool.
//
// pi's write renderer splits, normalizes and syntax-highlights the whole file content on every
// render (and re-highlights the first lines on every streamed delta). While a large write streams
// this is O(n²) and can cost seconds of CPU. Here only the visible lines are processed, syntax
// highlighting is deferred until the call is complete, and line counts are updated incrementally.
import { getLanguageFromPath, highlightCode } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";

const COLLAPSED_LINES = 10;

export interface WriteThemeLike {
  fg(color: string, text: string): string;
  bold(text: string): string;
}

export interface WriteRenderContext {
  lastComponent?: unknown;
  expanded?: boolean;
  isPartial?: boolean;
  cwd?: string;
}

interface WriteCache {
  rawContent: string;
  newlines: number;
  highlightKey?: string;
  highlighted?: string[];
}

export class FastWriteCallComponent extends Text {
  cache?: WriteCache;
  constructor() {
    super("", 0, 0);
  }
}

function countNewlines(text: string): number {
  let n = 0;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) n++;
  return n;
}

function replaceTabs(text: string): string {
  return text.replace(/\t/g, "   ");
}

function updateLineCount(component: FastWriteCallComponent, rawContent: string): number {
  let cache = component.cache;
  if (!cache || !rawContent.startsWith(cache.rawContent)) {
    cache = { rawContent: "", newlines: countNewlines(rawContent) };
    component.cache = cache;
  } else if (rawContent.length > cache.rawContent.length) {
    cache.newlines += countNewlines(rawContent.slice(cache.rawContent.length));
  }
  cache.rawContent = rawContent;
  const trimmed = rawContent.trim();
  if (trimmed === "") return 0;
  let trailingNewlines = 0;
  let end = rawContent.length;
  while (end > 0 && rawContent.charCodeAt(end - 1) === 10) {
    trailingNewlines++;
    end--;
  }
  return Math.max(0, cache.newlines - trailingNewlines + 1);
}

/** First `maxLines` lines of `text` without splitting the whole string. */
function firstLines(text: string, maxLines: number): string[] {
  const out: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length && out.length < maxLines; i++) {
    if (text.charCodeAt(i) === 10) {
      out.push(text.slice(start, i));
      start = i + 1;
    }
  }
  if (out.length < maxLines) out.push(text.slice(start));
  return out;
}

function pathDisplay(args: Record<string, unknown>, theme: WriteThemeLike): string {
  const raw = args.file_path !== undefined ? args.file_path : args.path;
  if (raw !== undefined && raw !== null && typeof raw !== "string") return theme.fg("error", "[invalid arg]");
  const path = typeof raw === "string" ? raw : "";
  return path ? theme.fg("accent", path) : theme.fg("toolOutput", "...");
}

function formatWriteCall(
  component: FastWriteCallComponent,
  args: Record<string, unknown>,
  theme: WriteThemeLike,
  context: WriteRenderContext,
): string {
  let text = `${theme.fg("toolTitle", theme.bold("write"))} ${pathDisplay(args, theme)}`;
  const rawContentArg = args.content;
  if (rawContentArg !== undefined && rawContentArg !== null && typeof rawContentArg !== "string") {
    return `${text}\n\n${theme.fg("error", "[invalid content arg - expected string]")}`;
  }
  const rawContent = typeof rawContentArg === "string" ? rawContentArg : "";
  if (!rawContent) return text;

  const totalLines = updateLineCount(component, rawContent);
  const normalized = rawContent.replace(/\r/g, "");
  const maxLines = context.expanded ? totalLines : COLLAPSED_LINES;
  const displayCount = Math.min(maxLines, totalLines);
  const lines = firstLines(normalized, displayCount).slice(0, displayCount);
  const rawPath = typeof args.file_path === "string" ? args.file_path : typeof args.path === "string" ? args.path : "";
  const lang = rawPath ? getLanguageFromPath(rawPath) : undefined;

  let rendered: string[];
  if (lang && !context.isPartial) {
    const source = replaceTabs(lines.join("\n"));
    const cache = component.cache!;
    const key = `${lang}\0${source}`;
    if (cache.highlightKey === key && cache.highlighted) rendered = cache.highlighted;
    else {
      rendered = highlightCode(source, lang).slice(0, displayCount);
      cache.highlightKey = key;
      cache.highlighted = rendered;
    }
  } else if (lang) {
    rendered = lines.map((line) => theme.fg("toolOutput", replaceTabs(line)));
  } else {
    rendered = lines.map((line) => theme.fg("toolOutput", replaceTabs(line)));
  }

  text += `\n\n${rendered.join("\n")}`;
  const remaining = totalLines - displayCount;
  if (remaining > 0) {
    text += `${theme.fg("muted", `\n... (${remaining} more lines, ${totalLines} total,`)} ctrl+o to expand${theme.fg("muted", ")")}`;
  }
  return text;
}

export function fastWriteRenderCall(
  args: unknown,
  theme: WriteThemeLike,
  context: WriteRenderContext,
): FastWriteCallComponent {
  const component =
    context.lastComponent instanceof FastWriteCallComponent
      ? context.lastComponent
      : new FastWriteCallComponent();
  component.setText(formatWriteCall(component, (args ?? {}) as Record<string, unknown>, theme, context));
  return component;
}
