// Install-layout detection and actionable recovery text for a broken install.

/** How this copy of the CLI was launched. */
export type InstallMethod = "npx" | "global" | "unknown";

// A resolved script path inside a package dir — `<prefix>/lib/node_modules/free-pi-cli/…`
// for npm -g, or another package manager's global root — is a real install.
// A project-local node_modules/free-pi-cli is ambiguous (npm-script or local-bin
// launch), so only known global roots count.
const PACKAGE_DIR_PATH =
  /(\/lib\/node_modules|\/npm\/node_modules|\/nodejs\/node_modules|\/nvm\/v[^/]+\/node_modules|\/\.bun\/install\/global\/node_modules)\/free-pi-cli(\/|$)/i;

/**
 * The launch path, from npm's environment markers and the resolved script path.
 * npm sets these markers for `npx`/`npm exec` runs; a project-local install is
 * normally launched through npx too, so the env check lands before the path check.
 */
export function detectInstallMethod(env: Record<string, string | undefined>, cliRealpath: string): InstallMethod {
  // npm_config_user_agent alone is set for `npm run` scripts and local bins too, so it is not proof of npx.
  if (env.npm_command === "exec" || env.npm_lifecycle_event === "npx") return "npx";
  if (PACKAGE_DIR_PATH.test(cliRealpath)) return "global";
  return "unknown";
}

/**
 * Copy-pasteable cache-clearing recovery commands when `npx` serves a stale
 * or partially extracted cache or a global npm install fails to overwrite in place.
 */
export function cacheClearUpdateLines(method: InstallMethod): string[] {
  if (method === "global") {
    return [
      "If it still fails, clear the npm cache and reinstall:",
      "  npm cache clean --force && npm i -g free-pi-cli@latest",
    ];
  }
  return [
    "If it still starts an old version, clear the npx cache and run it again:",
    "  rm -rf ~/.npm/_npx && npm cache clean --force && npx --yes free-pi-cli@latest",
  ];
}

/** Actionable recovery text when an externalized SDK or openai module is missing/corrupted. */
export function brokenInstallMessage(detail: string, method: InstallMethod): string {
  const head =
    `Freepi's installation looks incomplete (${detail}). ` +
    `This usually happens when an npx or npm install was interrupted or partially cached.`;
  if (method === "global") {
    return [
      head,
      "From a trusted folder (for example: cd ~), reinstall:",
      "  npm i -g free-pi-cli@latest",
      ...cacheClearUpdateLines("global"),
    ].join("\n");
  }
  const lines = [
    head,
    "From a trusted folder (for example: cd ~), clear the cache and re-run:",
    ...cacheClearUpdateLines("npx").slice(1),
  ];
  if (method === "unknown") {
    lines.push("or, for a global install: npm cache clean --force && npm i -g free-pi-cli@latest");
  }
  return lines.join("\n");
}
