import { afterAll, describe, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { patchSurrogateSanitizer, patchTransformMessages } from "../scripts/patch-sdk";

const PKG_DIR = join(import.meta.dir, "..");
const tempDirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

describe("fast SDK patches", () => {
  test("sanitizeSurrogates keeps well-formed strings and strips lone surrogates", async () => {
    const root = tempDir("freepi-fast-sdk-");
    const modules = join(root, "node_modules");
    const src = join(PKG_DIR, "node_modules/@earendil-works/pi-ai/dist/utils/sanitize-unicode.js");
    const dest = join(modules, "@earendil-works/pi-ai/dist/utils/sanitize-unicode.js");
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(src, dest);
    patchSurrogateSanitizer(modules);
    const mod = await import(pathToFileURL(dest).href);
    const valid = "hello 😀 café";
    expect(mod.sanitizeSurrogates(valid)).toBe(valid);
    const lone = `bad \ud800 x \udc00`;
    expect(mod.sanitizeSurrogates(lone)).toBe("bad  x ");
    expect(mod.sanitizeSurrogates("")).toBe("");
  });

  test("replaceImagesWithPlaceholder returns text-only content arrays untouched and still downgrades images", async () => {
    const root = tempDir("freepi-fast-sdk-");
    const modules = join(root, "node_modules");
    const src = join(PKG_DIR, "node_modules/@earendil-works/pi-ai/dist/api/transform-messages.js");
    const dest = join(modules, "@earendil-works/pi-ai/dist/api/transform-messages.js");
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(src, dest);
    patchTransformMessages(modules);
    expect((await import("node:fs")).readFileSync(dest, "utf8")).toContain("freePiNoImages");
    const mod = await import(pathToFileURL(dest).href);
    const model = { provider: "free-pi", api: "openai-completions", id: "m", input: ["text"] };
    const textContent = [{ type: "text", text: "only text" }];
    const user = { role: "user", content: textContent };
    const out = mod.transformMessages([user], model, (id: string) => id);
    expect(out[0].content).toBe(textContent);
    const withImage = {
      role: "user",
      content: [
        { type: "text", text: "before" },
        { type: "image", data: "abc", mimeType: "image/png" },
      ],
    };
    const downgraded = mod.transformMessages([withImage], model, (id: string) => id);
    expect(downgraded[0].content).toEqual([
      { type: "text", text: "before" },
      { type: "text", text: "(image omitted: model does not support images)" },
    ]);
  });
});
