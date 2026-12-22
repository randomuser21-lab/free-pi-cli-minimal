// Only stack labels may leave the project during skill lookup.
// Never walks subdirectories recursively; adds zero tokens to non-matching repos.
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

export type StackSkillName = "flutter-mobile" | "godot-game-ui" | "browser-extension";

const MAX_SNIFF_BYTES = 32 * 1024;

function readSnippet(filePath: string): string | undefined {
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size === 0 || st.size > MAX_SNIFF_BYTES) return undefined;
    return readFileSync(filePath, "utf8");
  } catch {
    return undefined;
  }
}

function hasBrowserExtensionMarker(cwd: string): boolean {
  for (const rel of ["manifest.json", join("public", "manifest.json"), join("src", "manifest.json")]) {
    const raw = readSnippet(join(cwd, rel));
    if (raw && /"manifest_version"\s*:\s*[23]\b/.test(raw)) return true;
  }
  return false;
}

/**
 * Detects which stack-specific instructions apply to `cwd`.
 * Fast, synchronous, and strictly top-level (no recursive directory traversal).
 */
export function detectStackSkills(cwd: string): StackSkillName[] {
  const found: StackSkillName[] = [];

  const pubspec = readSnippet(join(cwd, "pubspec.yaml"));
  if (pubspec && /^\s*flutter\s*:/m.test(pubspec)) {
    found.push("flutter-mobile");
  }

  if (existsSync(join(cwd, "project.godot"))) {
    found.push("godot-game-ui");
  }

  if (hasBrowserExtensionMarker(cwd)) {
    found.push("browser-extension");
  }

  return found;
}
