// Test-only theme fixture: load the dark theme directly from the installed pi package instead of
// going through initTheme(), whose getThemesDir() honors PI_PACKAGE_DIR from the parent harness and
// points at the compiled binary's dark-only runtime in tests run inside free-pi-cli.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Theme } from "@earendil-works/pi-coding-agent";
import { getTerminalColorMode } from "@earendil-works/pi-tui";

const THEME_KEY = Symbol.for("@earendil-works/pi-coding-agent:theme");
const OLD_THEME_KEY = Symbol.for("@mariozechner/pi-coding-agent:theme");

interface ThemeJson {
  name?: string;
  appearance?: "dark" | "light";
  vars?: Record<string, string>;
  colors: Record<string, string>;
}

const distDir = dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent")));
const darkJson = JSON.parse(
  readFileSync(join(distDir, "modes", "interactive", "theme", "dark.json"), "utf8"),
) as ThemeJson;

function resolveColor(value: string, vars: Record<string, string>): string {
  let current = value;
  const seen = new Set<string>();
  while (Object.hasOwn(vars, current) && !seen.has(current)) {
    seen.add(current);
    current = vars[current]!;
  }
  return current;
}

/** Installs a deterministic dark Theme on pi's global theme slot and returns it. */
export function installTestTheme(overrides: Record<string, string> = {}): Theme {
  const vars = darkJson.vars ?? {};
  const colors: Record<string, string> = {};
  for (const [key, value] of Object.entries(darkJson.colors)) colors[key] = resolveColor(value, vars);
  Object.assign(colors, overrides);
  const theme = new Theme(colors as never, {} as never, getTerminalColorMode(), {
    name: darkJson.name ?? "dark",
    appearance: darkJson.appearance ?? "dark",
  });
  const globals = globalThis as Record<symbol, unknown>;
  globals[THEME_KEY] = theme;
  globals[OLD_THEME_KEY] = theme;
  return theme;
}
