import { describe, expect, test } from "bun:test";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import {
  formatMediaHeader,
  formatMediaProgress,
  formatUserPromptLines,
  renderGradientBar,
  statusBullet,
} from "../src/cli-chrome";

describe("cli-chrome visual primitives", () => {
  test("renderGradientBar emits 24-bit RGB purple->mint gradient and degrades cleanly", () => {
    const tc = renderGradientBar(0.75, 16, { trueColor: true, noColor: false });
    expect(visibleWidth(tc)).toBe(16);
    expect(tc).toContain("\x1b[38;2;");
    expect(stripTerminalSequences(tc)).toBe("━".repeat(16));

    const plain = renderGradientBar(0.5, 10, { noColor: true });
    expect(plain).toBe("=====-----");
  });

  test("statusBullet and formatMediaHeader / formatMediaProgress stay within maxWidth", () => {
    expect(stripTerminalSequences(statusBullet("running", { trueColor: true }))).toBe("◐");
    expect(stripTerminalSequences(statusBullet("done", { trueColor: true }))).toBe("●");
    expect(stripTerminalSequences(statusBullet("info", { trueColor: true }))).toBe("✓");
    expect(stripTerminalSequences(statusBullet("error", { trueColor: true }))).toBe("✗");

    const hdr = formatMediaHeader("Image: GPT Image", "2 files", { trueColor: true, maxWidth: 40 });
    expect(stripTerminalSequences(hdr)).toBe("● Image: GPT Image · 2 files");
    expect(visibleWidth(hdr)).toBeLessThanOrEqual(40);

    const prog = formatMediaProgress("images/mug.png, images/icons.png", 1, "done", {
      trueColor: true,
      maxWidth: 64,
      barWidth: 16,
    });
    expect(visibleWidth(prog)).toBeLessThanOrEqual(64);
    expect(stripTerminalSequences(prog)).toContain("done");
    expect(stripTerminalSequences(prog)).toContain("━".repeat(16));
  });

  test("formatUserPromptLines strips full-width background SGR and prefixes › chevron", () => {
    const raw = [
      "\x1b[48;2;30;45;60m   \x1b[0m",
      "\x1b[48;2;30;45;60m make a sage mug photo   \x1b[0m",
      "\x1b[48;2;30;45;60m and an icon set         \x1b[0m",
      "",
    ];
    const out = formatUserPromptLines(raw, { noColor: true });
    expect(out).toEqual(["› make a sage mug photo", "  and an icon set"]);
    for (const l of out) expect(l).not.toContain("\x1b[48;");
  });

});
