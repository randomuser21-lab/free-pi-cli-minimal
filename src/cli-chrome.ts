// Clean `› prompt` user message formatting (replaces full-width tinted bars).
import { getCapabilities, stripTerminalSequences } from "@earendil-works/pi-tui";

export interface ChromeColorOptions {
  trueColor?: boolean;
  noColor?: boolean;
}

const MUTED_RGB = [138, 138, 154] as const; // #8a8a9a quiet gray

function colorFlags(opts?: ChromeColorOptions): { trueColor: boolean; noColor: boolean } {
  const noColor = opts?.noColor ?? Boolean(process.env.NO_COLOR);
  if (noColor) return { trueColor: false, noColor: true };
  const trueColor = opts?.trueColor ?? Boolean(getCapabilities().trueColor);
  return { trueColor, noColor: false };
}

function fgRgb(rgb: readonly [number, number, number], text: string): string {
  return `\x1b[38;2;${rgb[0]};${rgb[1]};${rgb[2]}m${text}\x1b[39m`;
}

// Strips background SGR codes (40-47, 48;..., 100-107) while preserving foreground/bold styles and OSC 133 prompt markers.
const BG_SGR_RE = /\x1b\[(?:48;2;\d+;\d+;\d+|48;5;\d+|4[0-7]|10[0-7])m/g;
const LEADING_OSC_RE = /^((?:\x1b\][^\x07\x1b]*(?:\x07|\x1b\\))+)/;

/**
 * Converts pi's full-width tinted user-message block into clean `› prompt` lines
 * with quiet breathing room and no heavy background bar. Preserves leading OSC 133 prompt-zone codes.
 */
export function formatUserPromptLines(lines: string[], opts?: ChromeColorOptions): string[] {
  const { trueColor, noColor } = colorFlags(opts);
  const chevron = noColor ? "› " : trueColor ? fgRgb(MUTED_RGB, "› ") : "\x1b[90m› \x1b[39m";
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    const plain = stripTerminalSequences(raw).trim();
    if (plain === "" && out.length === 0) continue;
    const oscMatch = LEADING_OSC_RE.exec(raw);
    const leadingOsc = oscMatch ? oscMatch[1]! : "";
    const body = (oscMatch ? raw.slice(leadingOsc.length) : raw)
      .replace(BG_SGR_RE, "")
      .replace(/^ +/, "")
      .replace(/ +(\x1b\[0m)?$/, "");
    out.push(out.length === 0 ? `${leadingOsc}${chevron}${body}` : `${leadingOsc}  ${body}`);
  }
  while (out.length > 0 && stripTerminalSequences(out[out.length - 1]!).trim() === "") {
    out.pop();
  }
  return out;
}
