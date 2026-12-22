import { describe, expect, test } from "bun:test";
import {
  formatPasteMarker,
  installPastePolish,
  isFallbackPasteKey,
  sanitizePastedText,
  shouldCollapsePaste,
  wrapBracketedPaste,
} from "../src/paste-polish";

describe("paste-polish helpers", () => {
  test("recognizes non-Latin Alt+V paste sequences", () => {
    expect(isFallbackPasteKey("\x16")).toBe(false);
    expect(isFallbackPasteKey("\x1b\u043c")).toBe(true);
    expect(isFallbackPasteKey("\x1b\u041c")).toBe(true);
    expect(isFallbackPasteKey("\x1b\u03c9")).toBe(true);
  });

  test("wrapBracketedPaste strips embedded paste end markers", () => {
    expect(wrapBracketedPaste("hello\x1b[201~world")).toBe("\x1b[200~helloworld\x1b[201~");
  });

  test("shouldCollapsePaste triggers at >= 4 lines or > 400 chars", () => {
    expect(shouldCollapsePaste("a\nb\nc")).toBe(false);
    expect(shouldCollapsePaste("a\nb\nc\nd")).toBe(true);
    expect(shouldCollapsePaste("x".repeat(400))).toBe(false);
    expect(shouldCollapsePaste("x".repeat(401))).toBe(true);
  });

  test("formatPasteMarker formats line count or char count matching pi-tui Editor", () => {
    expect(formatPasteMarker(1, "a\nb\nc\nd")).toBe("[paste #1 +4 lines]");
    expect(formatPasteMarker(2, "x".repeat(450))).toBe("[paste #2 450 chars]");
  });

  test("sanitizePastedText decodes tmux csi-u control sequences into real newlines", () => {
    expect(sanitizePastedText("line1\x1b[106;5uline2\x1b[106;5uline3")).toBe("line1\nline2\nline3");
    expect(sanitizePastedText("a\x1b[65;5ub")).toBe("ab");
    expect(sanitizePastedText("bad\x00byte\x1b[27;5u")).toBe("badbyte");
  });
});

describe("installPastePolish", () => {
  test("routes Russian Alt+V to onPasteImage", () => {
    let pasteCalls = 0;
    const seen: string[] = [];
    const editor = {
      isInPaste: false,
      onPasteImage: () => {
        pasteCalls += 1;
      },
      handleInput: (data: string) => {
        seen.push(data);
      },
    };
    const { dispose } = installPastePolish({ defaultEditor: editor });
    try {
      editor.handleInput("\x1b\u043c");
      editor.handleInput("a");
      expect(pasteCalls).toBe(1);
      expect(seen).toEqual(["a"]);
    } finally {
      dispose();
    }
  });

  test("flushes stuck editor pasteMode after watchdog timeout", async () => {
    const received: string[] = [];
    const editor = {
      isInPaste: false,
      handleInput(data: string) {
        received.push(data);
        if (data.startsWith("\x1b[200~")) this.isInPaste = true;
        if (data.includes("\x1b[201~")) this.isInPaste = false;
      },
    };
    const { dispose } = installPastePolish({ defaultEditor: editor }, { watchdogMs: 25 });
    try {
      editor.handleInput("\x1b[200~truncated paste");
      expect(editor.isInPaste).toBe(true);
      await new Promise((r) => setTimeout(r, 120));
      expect(editor.isInPaste).toBe(false);
      expect(received[received.length - 1]).toBe("\x1b[201~");
    } finally {
      dispose();
    }
  });

  test("a resumed paste after the watchdog stays inside paste mode and never submits a CR", async () => {
    const received: string[] = [];
    const editor = {
      isInPaste: false,
      handleInput(data: string) {
        received.push(data);
        if (data.includes("\x1b[200~")) this.isInPaste = true;
        if (data.includes("\x1b[201~")) this.isInPaste = false;
      },
    };
    const { dispose } = installPastePolish({ defaultEditor: editor }, { watchdogMs: 25 });
    try {
      editor.handleInput("\x1b[200~first");
      await new Promise((r) => setTimeout(r, 40)); // first watchdog: recovery grace, still paste mode
      expect(editor.isInPaste).toBe(true);
      editor.handleInput("\rsecond\r"); // continuation must be buffered, not submitted as keys
      expect(editor.isInPaste).toBe(true);
      editor.handleInput("\x1b[201~");
      expect(editor.isInPaste).toBe(false);
      expect(received.filter((d) => d === "\r")).toEqual([]);
      expect(received.join("")).toContain("\rsecond\r");
    } finally {
      dispose();
    }
  });

  test("flushes stuck StdinBuffer created lazily via terminal.setupStdinBuffer", async () => {
    const emitted: string[] = [];
    const terminal: { stdinBuffer?: Record<string, unknown>; setupStdinBuffer: () => void } = {
      stdinBuffer: undefined,
      setupStdinBuffer() {
        this.stdinBuffer = {
          pasteMode: false,
          pasteBuffer: "",
          process(data: Buffer | string) {
            const s = String(data);
            if (s.startsWith("\x1b[200~")) {
              this.pasteMode = true;
              this.pasteBuffer = String(this.pasteBuffer) + s.slice(6);
            }
          },
          emit(evt: string, val: unknown) {
            if (evt === "paste") emitted.push(String(val));
            return true;
          },
        };
      },
    };
    const { dispose } = installPastePolish({ ui: { terminal } }, { watchdogMs: 25 });
    try {
      terminal.setupStdinBuffer();
      const buf = terminal.stdinBuffer as { pasteMode: boolean; process: (s: string) => void };
      buf.process("\x1b[200~lost-end-marker");
      expect(buf.pasteMode).toBe(true);
      await new Promise((r) => setTimeout(r, 120));
      expect(buf.pasteMode).toBe(false);
      expect(emitted).toEqual(["lost-end-marker"]);
    } finally {
      dispose();
    }
  });

  test("collapses >= 4 line pastes into pi-tui [paste #N ...] marker", () => {
    let inserted = "";
    const editor = {
      pastes: new Map<number, string>(),
      pasteCounter: 0,
      getText: () => inserted,
      insertTextAtCursor: (t: string) => {
        inserted += t;
      },
      handlePaste: (t: string) => {
        inserted += t;
      },
    };
    const { dispose } = installPastePolish({ defaultEditor: editor });
    try {
      editor.handlePaste("line1\nline2\nline3\nline4");
      expect(inserted).toBe("[paste #1 +4 lines]");
      expect(editor.pastes.get(1)).toBe("line1\nline2\nline3\nline4");
      editor.handlePaste("short text");
      expect(inserted).toBe("[paste #1 +4 lines]short text");
    } finally {
      dispose();
    }
  });

  test("a late paste continuation after the watchdog is kept as paste and does not dispatch CR bytes", async () => {
    const emitted: string[] = [];
    const dispatched: string[] = [];
    const terminal: { stdinBuffer?: Record<string, unknown>; setupStdinBuffer: () => void } = {
      stdinBuffer: undefined,
      setupStdinBuffer() {
        this.stdinBuffer = {
          pasteMode: false,
          pasteBuffer: "",
          process(data: Buffer | string) {
            const s = String(data);
            if (!this.pasteMode && s.includes("\x1b[200~")) {
              this.pasteMode = true;
              this.pasteBuffer = s.slice(s.indexOf("\x1b[200~") + 6);
            } else if (this.pasteMode) {
              this.pasteBuffer += s;
            } else dispatched.push(s);
            const idx = String(this.pasteBuffer).indexOf("\x1b[201~");
            if (this.pasteMode && idx !== -1) {
              const content = String(this.pasteBuffer).slice(0, idx);
              const rest = String(this.pasteBuffer).slice(idx + 6);
              this.pasteMode = false;
              this.pasteBuffer = "";
              if (content) emitted.push(content);
              if (rest) dispatched.push(rest);
            }
          },
          emit(evt: string, val: unknown) {
            if (evt === "paste") emitted.push(String(val));
            return true;
          },
        };
      },
    };
    const { dispose } = installPastePolish({ ui: { terminal } }, { watchdogMs: 25 });
    try {
      terminal.setupStdinBuffer();
      const buf = terminal.stdinBuffer as { pasteMode: boolean; process: (s: string) => void };
      buf.process("\x1b[200~first");
      await new Promise((r) => setTimeout(r, 40));
      buf.process("\rsecond\r");
      expect(buf.pasteMode).toBe(true);
      expect(dispatched).toEqual([]);
      buf.process("\x1b[201~");
      expect(buf.pasteMode).toBe(false);
      expect(dispatched).toEqual([]);
      expect(emitted).toEqual(["first\rsecond\r"]);
    } finally {
      dispose();
    }
  });
});
