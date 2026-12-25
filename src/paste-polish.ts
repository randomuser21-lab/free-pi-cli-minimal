// Paste reliability & ergonomics patches for InteractiveMode / pi-tui:
// 1. Bind non-Latin Alt+V (e.g., Russian \x1bм) to onPasteImage.
// 2. Route clipboard text paste through bracketed paste (\x1b[200~...\x1b[201~) so sanitization and
//    multi-line collapsing apply consistently.
// 3. Watchdog timer (1500ms) flushes stuck bracketed-paste state if \x1b[201~ is dropped over SSH/tmux
//    (hooks terminal.setupStdinBuffer / terminal.start so dynamically created StdinBuffer instances are covered).
// 4. Lower multi-line paste collapse threshold (>=4 lines or >400 chars) using pi-tui's exact [paste #N ...]
//    marker format.

const PASTE_WATCHDOG_MS = 1500;
const COLLAPSE_MIN_LINES = 4;
const COLLAPSE_MIN_CHARS = 400;

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";

/** Non-Latin keyboard layouts where the physical V key emits a different character with Alt (ESC prefix). */
const NON_LATIN_ALT_V = new Set([
  "\x1b\u043c", // Russian/Ukrainian/Belarusian Cyrillic lowercase м
  "\x1b\u041c", // Cyrillic uppercase М
  "\x1b\u03c9", // Greek lowercase ω
  "\x1b\u03a9", // Greek uppercase Ω
  "\x1b\u05d4", // Hebrew ה
  "\x1b\u0631", // Arabic ر
]);

/** True when `data` is a paste key sequence that pi-coding-agent's default keybinding misses. */
export function isFallbackPasteKey(data: string): boolean {
  return NON_LATIN_ALT_V.has(data);
}

/** Wraps pasted text in bracketed-paste markers, stripping embedded end markers so it cannot break framing. */
export function wrapBracketedPaste(text: string): string {
  const safe = text.replaceAll(PASTE_END, "").replaceAll(PASTE_START, "");
  return `${PASTE_START}${safe}${PASTE_END}`;
}

/** True when a pasted text chunk should collapse into a compact [Pasted text #N +M lines] marker. */
export function shouldCollapsePaste(text: string): boolean {
  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (normalized.length > COLLAPSE_MIN_CHARS) return true;
  const lineCount = normalized.split("\n").length;
  return lineCount >= COLLAPSE_MIN_LINES;
}

/** Formats a collapsed paste marker matching pi-tui Editor's exact `\[paste #(\d+)...\]` expansion regex. */
export function formatPasteMarker(id: number, text: string): string {
  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = normalized.split("\n").length;
  if (lines >= COLLAPSE_MIN_LINES) {
    return `[paste #${id} +${lines} lines]`;
  }
  return `[paste #${id} ${normalized.length} chars]`;
}

/** Decodes tmux csi-u Ctrl+<letter> encodings (notably newlines as ESC[106;5u) like pi-tui Editor. */
function decodeCsiUControls(text: string): string {
  return text.replace(/\x1b\[(\d+);5u/g, (_match, code) => {
    const cp = Number(code);
    if (cp >= 97 && cp <= 122) return String.fromCharCode(cp - 96);
    if (cp >= 65 && cp <= 90) return String.fromCharCode(cp - 64);
    return "";
  });
}

/** Strips unsafe C0 control chars (< 0x20 except \n and \t) and normalizes line endings + tabs like pi-tui Editor. */
export function sanitizePastedText(text: string): string {
  return decodeCsiUControls(text)
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/\t/g, "    ")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
}

interface EditorLike {
  handleInput?: (data: string) => void;
  handlePaste?: (text: string) => void;
  insertTextAtCursor?: (text: string) => void;
  onPasteImage?: () => void;
  isInPaste?: boolean;
  pasteBuffer?: string;
  pastes?: Map<number, string>;
  pasteCounter?: number;
  getText?: () => string;
}

interface StdinBufferLike {
  pasteMode?: boolean;
  pasteBuffer?: string;
  process?: (data: Buffer | string) => void;
  flush?: () => string[];
  emit?: (event: string, ...args: unknown[]) => boolean;
}

interface TerminalLike {
  stdinBuffer?: StdinBufferLike;
  setupStdinBuffer?: () => void;
  start?: (...args: unknown[]) => unknown;
}

interface ModeLike {
  defaultEditor?: EditorLike;
  editor?: EditorLike;
  handleClipboardPaste?: () => Promise<void> | void;
  ui?: {
    terminal?: TerminalLike;
    requestRender?: () => void;
  };
}

interface PastePolishOptions {
  watchdogMs?: number;
}

/**
 * Installs paste reliability & ergonomics patches on an InteractiveMode instance.
 * Safe no-op on any missing internals; returns a cleanup function for timers (used by tests).
 */
export function installPastePolish(mode: object, opts: PastePolishOptions = {}): { dispose: () => void } {
  const m = mode as ModeLike;
  const watchdogMs = opts.watchdogMs ?? PASTE_WATCHDOG_MS;
  let editorWatchdog: ReturnType<typeof setTimeout> | undefined;
  let stdinWatchdog: ReturnType<typeof setTimeout> | undefined;
  let editorRecovering = false;
  let stdinRecovering = false;

  const clearWatchdogs = () => {
    if (editorWatchdog) {
      clearTimeout(editorWatchdog);
      editorWatchdog = undefined;
    }
    if (stdinWatchdog) {
      clearTimeout(stdinWatchdog);
      stdinWatchdog = undefined;
    }
  };

  const editor = m.defaultEditor ?? m.editor;
  if (editor && typeof editor.handleInput === "function") {
    const origHandleInput = editor.handleInput.bind(editor);
    const armEditorWatchdog = () => {
      if (editorWatchdog) clearTimeout(editorWatchdog);
      editorWatchdog = setTimeout(() => {
        editorWatchdog = undefined;
        if (!editor.isInPaste) {
          editorRecovering = false;
          return;
        }
        // First silence: keep accepting data as paste (the end marker may still arrive late). Second silence:
        // close the stuck paste so input never locks permanently, without ever interpreting continuation CRs as submit.
        if (!editorRecovering) {
          editorRecovering = true;
          armEditorWatchdog();
          return;
        }
        editorRecovering = false;
        origHandleInput(PASTE_END);
        m.ui?.requestRender?.();
      }, watchdogMs);
      editorWatchdog.unref?.();
    };
    editor.handleInput = (data: string) => {
      // Fallback paste key (non-Latin Alt+V like Russian \x1bм)
      if (!editor.isInPaste && isFallbackPasteKey(data) && typeof editor.onPasteImage === "function") {
        editor.onPasteImage();
        return;
      }
      origHandleInput(data);
      // Stuck-paste watchdog: if a terminal drops \x1b[201~, flush after two watchdog periods so input never locks.
      if (editor.isInPaste) armEditorWatchdog();
      else {
        editorRecovering = false;
        if (editorWatchdog) {
          clearTimeout(editorWatchdog);
          editorWatchdog = undefined;
        }
      }
    };
  }

  // Lower multi-line paste collapse threshold (>=4 lines or >400 chars).
  if (editor && typeof editor.handlePaste === "function") {
    const origHandlePaste = editor.handlePaste.bind(editor);
    editor.handlePaste = (pastedText: string) => {
      const cleaned = sanitizePastedText(pastedText);
      // Collapse 4+ lines or >400 chars into pi-tui's exact [paste #N ...] marker when pi-tui's internal paste map is available.
      // sanitizePastedText above already matches pi-tui's CSI-u decoding, so tmux newlines survive.
      if (
        shouldCollapsePaste(cleaned) &&
        editor.pastes instanceof Map &&
        typeof editor.pasteCounter === "number" &&
        typeof editor.insertTextAtCursor === "function"
      ) {
        // Match pi's "paste a path after a word" spacing rule before inserting the marker.
        const current = typeof editor.getText === "function" ? editor.getText() : "";
        const cursor =
          typeof (editor as { getCursor?: () => { line?: number; col?: number } }).getCursor === "function"
            ? (editor as { getCursor: () => { line?: number; col?: number } }).getCursor()
            : undefined;
        const lineText = cursor && typeof cursor.line === "number" ? (current.split("\n")[cursor.line] ?? "") : current;
        const beforeCursor = cursor && typeof cursor.col === "number" ? lineText.slice(0, cursor.col) : lineText;
        // Match pi's own rule: add a space after a word char before a path-like paste.
        const needsSpace = /^[/~.]/.test(cleaned) && /\w$/.test(beforeCursor);
        editor.pasteCounter += 1;
        const id = editor.pasteCounter;
        editor.pastes.set(id, cleaned);
        editor.insertTextAtCursor(`${needsSpace ? " " : ""}${formatPasteMarker(id, cleaned)}`);
        return;
      }
      origHandlePaste(cleaned);
    };
  }

  // Route clipboard text paste through bracketed paste so collapsing & control-char filtering apply.
  if (typeof m.handleClipboardPaste === "function" && editor && typeof editor.handleInput === "function") {
    const origClipboardPaste = m.handleClipboardPaste.bind(m);
    let clipboardDepth = 0;
    const baseInsert = editor.insertTextAtCursor?.bind(editor);
    if (baseInsert) {
      editor.insertTextAtCursor = (text: string) => {
        if (clipboardDepth > 0) {
          clipboardDepth = 0;
          editor.handleInput!(wrapBracketedPaste(text));
          return;
        }
        baseInsert(text);
      };
      m.handleClipboardPaste = async () => {
        clipboardDepth += 1;
        try {
          await origClipboardPaste();
        } finally {
          if (clipboardDepth > 0) clipboardDepth -= 1;
        }
      };
    }
  }

  // StdinBuffer watchdog: hook both existing stdinBuffer and future ones created by terminal.setupStdinBuffer / start.
  const patchedBuffers = new WeakSet<object>();
  const attachStdinWatchdog = (stdinBuf: StdinBufferLike | undefined) => {
    if (!stdinBuf || typeof stdinBuf.process !== "function" || patchedBuffers.has(stdinBuf)) return;
    patchedBuffers.add(stdinBuf);
    const origProcess = stdinBuf.process.bind(stdinBuf);
    const armStdinWatchdog = (buf: StdinBufferLike) => {
      if (stdinWatchdog) clearTimeout(stdinWatchdog);
      stdinWatchdog = setTimeout(() => {
        stdinWatchdog = undefined;
        if (!buf.pasteMode) {
          stdinRecovering = false;
          return;
        }
        // Keep buffering as paste while a late end marker or continuation arrives; only close after a second silence.
        if (!stdinRecovering) {
          stdinRecovering = true;
          armStdinWatchdog(buf);
          return;
        }
        stdinRecovering = false;
        const buffered = buf.pasteBuffer ?? "";
        buf.pasteMode = false;
        buf.pasteBuffer = "";
        if (buffered && typeof buf.emit === "function") {
          buf.emit("paste", buffered);
        }
        m.ui?.requestRender?.();
      }, watchdogMs);
      stdinWatchdog.unref?.();
    };
    stdinBuf.process = (data: Buffer | string) => {
      origProcess(data);
      if (stdinBuf.pasteMode) armStdinWatchdog(stdinBuf);
      else {
        stdinRecovering = false;
        if (stdinWatchdog) {
          clearTimeout(stdinWatchdog);
          stdinWatchdog = undefined;
        }
      }
    };
  };

  const terminal = m.ui?.terminal;
  if (terminal) {
    attachStdinWatchdog(terminal.stdinBuffer);
    if (typeof terminal.setupStdinBuffer === "function") {
      const origSetup = terminal.setupStdinBuffer.bind(terminal);
      terminal.setupStdinBuffer = () => {
        origSetup();
        attachStdinWatchdog(terminal.stdinBuffer);
      };
    } else if (typeof terminal.start === "function") {
      const origStart = terminal.start.bind(terminal);
      terminal.start = (...args: unknown[]) => {
        const res = origStart(...args);
        attachStdinWatchdog(terminal.stdinBuffer);
        return res;
      };
    }
  }

  return { dispose: clearWatchdogs };
}
