import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter } from "node:path";

/**
 * Best-effort copy. SSH / headless / missing clipboard tools must not throw
 * or block — the printed device code is the primary path.
 */
export function copyToClipboard(
  text: string,
  platform: NodeJS.Platform = process.platform,
  spawnImpl: typeof spawn = spawn,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  try {
    if (platform === "linux" && !env.DISPLAY && !env.WAYLAND_DISPLAY) return false;
    if (platform === "darwin" && !clipboardAvailable(platform, env)) return false;
    const cmd = clipboardCommand(platform, env);
    if (!cmd) return false;
    const child = spawnImpl(cmd.command, cmd.args, { stdio: ["pipe", "ignore", "ignore"] });
    child.on("error", () => {});
    child.stdin?.on?.("error", () => {});
    child.stdin?.write(text);
    child.stdin?.end();
    return true;
  } catch {
    return false;
  }
}

/** Linux needs a display and a clipboard binary; otherwise treat as headless. */
export function clipboardAvailable(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (platform === "darwin") return commandOnPath(clipboardCommand(platform, env)?.command, env);
  if (platform !== "linux") return false;
  if (!env.DISPLAY && !env.WAYLAND_DISPLAY) return false;
  return clipboardCommand(platform, env) !== null;
}

/** The absolute path of `command` resolved on env.PATH, or undefined. */
function resolveOnPath(command: string, env: NodeJS.ProcessEnv): string | undefined {
  if (command.includes("/")) return existsSync(command) ? command : undefined;
  for (const rawDir of (env.PATH ?? "").split(delimiter)) {
    const dir = rawDir.trim().replace(/^"+|"+$/g, "");
    if (!dir) continue;
    const candidate = `${dir}/${command}`;
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

function commandOnPath(command: string | undefined, env: NodeJS.ProcessEnv): boolean {
  return command !== undefined && resolveOnPath(command, env) !== undefined;
}

export function clipboardCommand(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv = process.env,
): { command: string; args: string[] } | null {
  if (platform === "darwin") return { command: "pbcopy", args: [] };
  // Linux: wl-copy only on a real Wayland session (WAYLAND_DISPLAY set); an
  // X11-only desktop goes straight to xclip, then xsel (issue #1211).
  if (platform === "linux") {
    const candidates: { command: string; args: string[] }[] = [
      ...(env.WAYLAND_DISPLAY ? [{ command: "wl-copy", args: [] }] : []),
      { command: "xclip", args: ["-selection", "clipboard"] },
      { command: "xsel", args: ["--clipboard", "--input"] },
    ];
    for (const cand of candidates) {
      if (commandOnPath(cand.command, env)) return cand;
    }
    return null;
  }
  return null;
}
