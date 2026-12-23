import { describe, expect, test } from "bun:test";
import { homedir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { AssistantMessageComponent, getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import { Markdown, MouseRegion, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import {
  installMermaidFastPath,
  installStreamingRenderPatch,
  newBlockCache,
  renderStreamingMarkdown,
  setStreamingDeferredRender,
  UpdateThrottle,
} from "../src/stream-perf";
import { createToolAliasesExtension } from "../src/tool-aliases";
import { FastWriteCallComponent, fastWriteRenderCall } from "../src/tool-render-perf";
import { installTestTheme } from "./test-theme";

installTestTheme();

describe("streaming update throttle", () => {
  test("flushes once immediately, coalesces updates, and forces the final update", () => {
    let now = 1000;
    let nextId = 1;
    const timers = new Map<number, { fn: () => void; ms: number }>();
    let cleared = 0;
    const throttle = new UpdateThrottle({
      intervalMs: 80,
      now: () => now,
      setTimer: (fn, ms) => {
        const id = nextId++;
        timers.set(id, { fn, ms });
        return { unref() {}, id } as unknown as { unref(): void };
      },
      clearTimer: (timer) => {
        const id = (timer as unknown as { id?: number }).id;
        if (id !== undefined && timers.delete(id)) cleared++;
      },
    });
    const component = {};
    const calls: Array<{ message: string; streaming: boolean }> = [];
    const original = function (this: unknown, message: unknown, streaming?: boolean) {
      expect(this).toBe(component);
      calls.push({ message: message as string, streaming: Boolean(streaming) });
    };

    throttle.update(component, original, "m1", true);
    expect(calls).toEqual([{ message: "m1", streaming: true }]);

    now = 1010;
    throttle.update(component, original, "m2", true);
    expect(calls).toHaveLength(1);
    expect(timers.size).toBe(1);
    expect([...timers.values()][0]!.ms).toBe(70);

    now = 1020;
    throttle.update(component, original, "m3", true);
    expect(calls).toHaveLength(1);
    expect(timers.size).toBe(1); // one pending timer, latest message wins

    now = 1080;
    for (const [id, timer] of [...timers]) {
      timers.delete(id);
      timer.fn();
    }
    expect(calls).toEqual([
      { message: "m1", streaming: true },
      { message: "m3", streaming: true },
    ]);
    expect(timers.size).toBe(0);

    now = 1090;
    throttle.update(component, original, "m2b", true);
    expect(timers.size).toBe(1);
    throttle.update(component, original, "final", false);
    expect(calls.at(-1)).toEqual({ message: "final", streaming: false });
    expect(timers.size).toBe(0);
    expect(cleared).toBe(1);
  });
});

describe("streaming markdown renderer", () => {
  test("caches completed blocks and keeps the active tail fast within budget", () => {
    const theme = getMarkdownTheme();
    const paragraph = "Voici une explication détaillée du problème et de la solution. ";
    const text =
      Array.from({ length: 120 }, (_, i) => `## Section ${i}\n\n${paragraph.repeat(2)}`).join("\n\n") +
      "\n\n```ts\n" +
      Array.from({ length: 120 }, (_, i) => `const value_${i} = computeSomething(${i});`).join("\n") +
      "\n```\n";
    const source = text;
    const cache = newBlockCache();
    const options = { transform: (t: string) => t };
    let maxWidth = 0;
    const started = performance.now();
    let last: string[] = [];
    for (let i = 0; i < source.length; i += 100) {
      const part = source.slice(0, i + 100);
      last = renderStreamingMarkdown(new Markdown(part, 1, 0, theme, undefined, options) as never, 100, cache);
      for (const line of last) maxWidth = Math.max(maxWidth, visibleWidth(line));
    }
    const ms = performance.now() - started;
    expect(last.length).toBeGreaterThan(1);
    expect(maxWidth).toBeLessThanOrEqual(100);
    expect(cache.lines.size).toBeGreaterThan(1);
    const plain = stripTerminalSequences(last.join("\n"));
    expect(plain).toContain("```ts");
    expect(ms).toBeLessThan(4000); // the uncached per-token renderer takes tens of seconds here
  });

  test("cache keys include the theme and default background style", () => {
    const theme = getMarkdownTheme();
    const cache = newBlockCache();
    const plain = new Markdown("hello", 1, 0, theme);
    const bg = new Markdown("hello", 1, 0, theme, { bgColor: (t: string) => `\x1b[41m${t}\x1b[0m` });
    const plainLines = renderStreamingMarkdown(plain as never, 40, cache);
    const bgLines = renderStreamingMarkdown(bg as never, 40, cache);
    expect(bgLines).not.toEqual(plainLines);
    const otherTheme = { ...theme };
    const other = renderStreamingMarkdown(new Markdown("hello", 1, 0, otherTheme as never) as never, 40, cache);
    expect(other).toEqual(plainLines);
  });

  test("long single-line paragraphs use the fast tail path", () => {
    const theme = getMarkdownTheme();
    const text = "Voici une explication détaillée du problème et de la solution. ".repeat(1000);
    const cache = newBlockCache();
    const lines = renderStreamingMarkdown(new Markdown(text, 1, 0, theme) as never, 100, cache);
    expect(lines.every((l) => visibleWidth(l) <= 100)).toBe(true);
    expect(stripTerminalSequences(lines.join("\n"))).toContain("Voici une explication");
  });

  test("streaming keeps markdown constructs exact beyond 4000 chars", () => {
    const theme = getMarkdownTheme();
    const filler = "Un paragraphe de remplissage suffisamment long pour dépasser le seuil. ".repeat(80);
    const cases: Array<[string, string]> = [
      ["loose ordered list", `1. first\n\n1. second\n\n1. third\n\n${filler}`],
      ["indented list continuation", `- item\n\n    continued paragraph\n\n${filler}`],
      ["indented code block with blank line", `    const a = 1;\n\n    const b = 2;\n\n${filler}`],
      ["reference link defined later", `See [docs][d].\n\n${filler}\n\n[d]: https://example.test\n`],
      ["backticks in a fence-looking line", `\`\`\`js\`\`\` is the tag\`\`\`\n\nplain text\n\n${filler}`],
    ];
    for (const [name, text] of cases) {
      expect(text.length).toBeGreaterThan(4000);
      const source = new Markdown(text, 1, 0, theme);
      const expected = source.render(60);
      const actual = renderStreamingMarkdown(new Markdown(text, 1, 0, theme) as never, 60, newBlockCache());
      expect(actual, name).toEqual(expected);
    }
  });

  test("streaming handles CRLF code blocks and emoji width", () => {
    const theme = getMarkdownTheme();
    const crlf = `\`\`\`ts\r\nconst a = 1;\r\n\r\nconst b = 2;\r\n\`\`\`\r\n${"x".repeat(4100)}`;
    const crlfLines = renderStreamingMarkdown(new Markdown(crlf, 1, 0, theme) as never, 60, newBlockCache());
    expect(crlfLines.join("\n")).not.toContain("\r");
    expect(stripTerminalSequences(crlfLines.join("\n"))).toContain("const b = 2;");
    const emoji = `${"ok ".repeat(1600)}✅ ⚠️`;
    const emojiLines = renderStreamingMarkdown(new Markdown(emoji, 1, 0, theme) as never, 60, newBlockCache());
    expect(emojiLines.every((line) => visibleWidth(line) <= 60)).toBe(true);
  });

  test("installed patch renders streaming content and forces the final text", () => {
    installStreamingRenderPatch();
    const component = new AssistantMessageComponent(undefined, false, undefined, "Thinking…", 1);
    component.updateContent(
      { role: "assistant", content: [{ type: "text", text: "bonjour" }], stopReason: "stop" } as never,
      true,
    );
    expect(stripTerminalSequences(component.render(80).join("\n"))).toContain("bonjour");
    // A throttled update does not replace the visible text immediately.
    component.updateContent(
      { role: "assistant", content: [{ type: "text", text: "bonjour le monde" }], stopReason: "stop" } as never,
      true,
    );
    expect(stripTerminalSequences(component.render(80).join("\n"))).not.toContain("monde");
    // The final update flushes immediately and restores pi's exact renderer.
    component.updateContent(
      { role: "assistant", content: [{ type: "text", text: "bonjour le monde" }], stopReason: "stop" } as never,
      false,
    );
    expect(stripTerminalSequences(component.render(80).join("\n"))).toContain("bonjour le monde");
  });
});

describe("fast write renderer", () => {
  const theme = { fg: (_c: string, t: string) => t, bold: (t: string) => t };
  const textOf = (component: FastWriteCallComponent) =>
    stripTerminalSequences((component as unknown as { text: string }).text);
  const content = Array.from({ length: 5000 }, (_, i) => `const value_${i} = computeSomething(${i}, "str"); // c`).join(
    "\n",
  );

  test("collapsed streaming of a 270KB file stays well under budget and reports the line count", () => {
    const args: Record<string, unknown> = { path: "big.ts", content: "" };
    const ctx = { cwd: process.cwd(), expanded: false, isPartial: true, lastComponent: undefined as unknown };
    const started = performance.now();
    for (let i = 0; i < content.length; i += 256) {
      args.content = content.slice(0, i + 256);
      ctx.lastComponent = fastWriteRenderCall(args, theme, ctx);
    }
    const ms = performance.now() - started;
    expect(ms).toBeLessThan(1500); // the SDK renderer takes several seconds with full highlighting
    const component = ctx.lastComponent as FastWriteCallComponent;
    expect(component).toBeInstanceOf(FastWriteCallComponent);
    const rendered = textOf(component);
    expect(rendered).toContain("write big.ts");
    expect(rendered).toContain("more lines, 5000 total");
    // The first 10 lines are shown, not the whole file.
    expect(rendered).toContain("const value_0 =");
    expect(rendered).not.toContain("const value_4999 =");
  });

  test("tool aliases registers the fast write renderer", () => {
    const tools: Record<string, { name: string; renderCall?: unknown }> = {};
    const pi = {
      registerTool: (tool: { name: string }) => (tools[tool.name] = tool),
      getSettings: () => ({}),
      on: () => {},
    };
    (createToolAliasesExtension() as unknown as { factory: (p: never) => void }).factory(pi as never);
    expect(tools.write?.renderCall).toBe(fastWriteRenderCall);
  });

  test("write path shortens home and keeps the rest of the display parity", () => {
    const path = join(homedir(), "project", "src", "a.ts");
    const rendered = textOf(
      fastWriteRenderCall({ path, content: "const x = 1;\n" }, theme, {
        expanded: false,
        isPartial: false,
        cwd: join(homedir(), "project"),
      }),
    );
    expect(rendered.startsWith(`write ~${path.slice(homedir().length)}`)).toBe(true);
  });

  test("whitespace-only content keeps its lines like pi", () => {
    const render = (value: string) =>
      textOf(fastWriteRenderCall({ path: "blank.txt", content: value }, theme, { expanded: false, isPartial: false }));
    expect(render("   ")).toBe("write blank.txt\n\n   ");
    expect(render("   \n   ")).toBe("write blank.txt\n\n   \n   ");
    expect(render("\n\n")).toBe("write blank.txt\n\n");
    expect(render("\t")).toBe("write blank.txt\n\n   ");
  });

  test("final collapsed render highlights only the visible preview", () => {
    const args = { path: "big.ts", content };
    const ctx = { cwd: process.cwd(), expanded: false, isPartial: false, lastComponent: undefined as unknown };
    const started = performance.now();
    const component = fastWriteRenderCall(args, theme, ctx);
    const ms = performance.now() - started;
    expect(ms).toBeLessThan(500);
    const rendered = textOf(component);
    expect(rendered).toContain("... (4990 more lines, 5000 total,");
    expect(rendered).toContain("ctrl+o to expand");
  });
});

describe("phase 2 streaming and markdown fixes", () => {
  test("a deferred throttle flush requests a render so paused text appears", () => {
    let now = 1000;
    let nextId = 1;
    const timers = new Map<number, () => void>();
    let requested = 0;
    const throttle = new UpdateThrottle({
      intervalMs: 80,
      now: () => now,
      setTimer: (fn) => {
        const id = nextId++;
        timers.set(id, fn);
        return { id } as unknown as { unref(): void };
      },
      clearTimer: (timer) => void timers.delete((timer as unknown as { id: number }).id),
    });
    setStreamingDeferredRender(() => requested++);
    try {
      const component = {};
      const original = () => {};
      throttle.update(component, original, "a", true);
      expect(requested).toBe(0);
      now = 1010;
      throttle.update(component, original, "b", true);
      expect(requested).toBe(0);
      for (const fn of [...timers.values()]) fn();
      expect(requested).toBe(1);
    } finally {
      setStreamingDeferredRender(undefined);
    }
  });

  test("mermaid transformer fast path skips the SDK transformer when there is no mermaid block", () => {
    let calls = 0;
    const mode: { mermaidMarkdownTransformer?: (md: string, context: unknown) => string } = {
      mermaidMarkdownTransformer: (md, _context) => {
        calls++;
        return `T:${md}`;
      },
    };
    installMermaidFastPath(mode);
    installMermaidFastPath(mode);
    expect(mode.mermaidMarkdownTransformer!("plain\r\ntext", {})).toBe("plain\r\ntext");
    expect(calls).toBe(0);
    expect(mode.mermaidMarkdownTransformer!("```Mermaid\ngraph TD\n```", {})).toBe("T:```Mermaid\ngraph TD\n```");
    expect(calls).toBe(1);
    expect(() => installMermaidFastPath({})).not.toThrow();
  });

  test("thinking markdown inside a MouseRegion is wrapped with its own streaming cache", () => {
    const theme = getMarkdownTheme();
    const text = `thinking ${"détail ".repeat(1000)}`;
    const original = new Markdown(text, 1, 0, theme, { italic: true } as never);
    const expected = renderStreamingMarkdown(original as never, 120, newBlockCache());
    const region = new MouseRegion(original as never, () => undefined);
    const component = { contentContainer: { children: [region] } };
    const throttle = new UpdateThrottle({
      intervalMs: 80,
      now: () => 1000,
      setTimer: () => ({ unref() {} }),
      clearTimer: () => {},
    });
    throttle.update(component, () => {}, "message", true);
    expect((region as unknown as { child: unknown }).child).not.toBe(original);
    const first = region.render(120);
    const second = region.render(120);
    expect(second).toBe(first);
    expect(first).toEqual(expected);
  });
});
