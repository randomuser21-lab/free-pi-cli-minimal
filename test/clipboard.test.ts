import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { clipboardAvailable, clipboardCommand, copyToClipboard } from "../src/clipboard";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});
const tmp = (p: string) => {
  const d = mkdtempSync(join(tmpdir(), p));
  dirs.push(d);
  return d;
};

describe("clipboardAvailable", () => {
  test("linux without DISPLAY or WAYLAND_DISPLAY is headless", () => {
    expect(clipboardAvailable("linux", { PATH: "/usr/bin" })).toBe(false);
    expect(copyToClipboard("x", "linux", undefined, { PATH: "/usr/bin" })).toBe(false);
  });

  test("linux with DISPLAY still needs the binary on PATH", () => {
    expect(clipboardAvailable("linux", { DISPLAY: ":0", PATH: "/tmp/does-not-exist" })).toBe(false);
  });
});

describe("linux clipboard fallback chain", () => {
  const x11 = (path: string) => ({ DISPLAY: ":0", PATH: path });
  const wayland = (path: string) => ({ DISPLAY: ":0", WAYLAND_DISPLAY: "wayland-1", PATH: path });

  test("Wayland: wl-copy is preferred when all three are on PATH", () => {
    const a = tmp("clip-a-"),
      b = tmp("clip-b-"),
      c = tmp("clip-c-");
    writeFileSync(join(a, "wl-copy"), "");
    writeFileSync(join(b, "xclip"), "");
    writeFileSync(join(c, "xsel"), "");
    expect(clipboardCommand("linux", wayland([b, c, a].join(delimiter)))).toEqual({ command: "wl-copy", args: [] });
  });

  test("X11 only (DISPLAY set, WAYLAND_DISPLAY unset): wl-copy is never picked — xclip, then xsel", () => {
    const a = tmp("clip-a-"),
      b = tmp("clip-b-"),
      c = tmp("clip-c-");
    writeFileSync(join(a, "wl-copy"), "");
    writeFileSync(join(b, "xclip"), "");
    writeFileSync(join(c, "xsel"), "");
    expect(clipboardCommand("linux", x11([a, b, c].join(delimiter)))).toEqual({
      command: "xclip",
      args: ["-selection", "clipboard"],
    });
    expect(clipboardCommand("linux", x11([a, c].join(delimiter)))).toEqual({
      command: "xsel",
      args: ["--clipboard", "--input"],
    });
    // wl-copy alone on X11 is not a usable clipboard for us.
    expect(clipboardCommand("linux", x11(a))).toBeNull();
    expect(clipboardAvailable("linux", x11(a))).toBe(false);
  });

  test("Wayland without wl-copy falls back to xclip, then xsel", () => {
    const b = tmp("clip-b-"),
      c = tmp("clip-c-");
    writeFileSync(join(b, "xclip"), "");
    writeFileSync(join(c, "xsel"), "");
    expect(clipboardCommand("linux", wayland([c, b].join(delimiter)))).toEqual({
      command: "xclip",
      args: ["-selection", "clipboard"],
    });
    expect(clipboardCommand("linux", wayland(c))).toEqual({ command: "xsel", args: ["--clipboard", "--input"] });
  });

  test("none of the three installed -> no command, copy returns false", () => {
    const empty = tmp("clip-empty-");
    expect(clipboardCommand("linux", wayland(empty))).toBeNull();
    expect(clipboardCommand("linux", x11(empty))).toBeNull();
    expect(copyToClipboard("x", "linux", undefined, x11(empty))).toBe(false);
  });
});
