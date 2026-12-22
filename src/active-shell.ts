// POSIX shell detection for the bash tool prompt hints.
import { getShellConfig } from "@earendil-works/pi-coding-agent";

export type ShellKind = "posix";
export type ActiveShellVariant = "zsh" | "bash" | "posix";

export interface ActiveShell {
  kind: ShellKind;
  variant: ActiveShellVariant;
  executable?: string;
  userShell?: string;
}

export interface ActiveShellProbe {
  env?: Record<string, string | undefined>;
  shellPath?: string;
  bashPath?: () => string | undefined;
}

const tryGet = <T>(f: () => T): T | undefined => {
  try {
    return f();
  } catch {
    return undefined;
  }
};

const defaultBashPath = (shellPath?: string) => tryGet(() => getShellConfig(shellPath).shell);

function shellBasename(exe: string): string {
  const parts = exe.split("/").filter(Boolean);
  return (parts[parts.length - 1] ?? exe).toLowerCase();
}

export function detectShell(): ShellKind {
  return "posix";
}

export function detectActiveShell(p: ActiveShellProbe = {}): ActiveShell {
  const env = p.env ?? process.env;
  const toolExe = p.shellPath ?? (p.bashPath ? p.bashPath() : defaultBashPath(p.shellPath));
  const toolBase = toolExe ? shellBasename(toolExe) : "";
  const userBase = env.SHELL ? shellBasename(env.SHELL) : "";
  const base = toolBase || userBase;
  const userShell = userBase && toolBase && userBase !== toolBase ? userBase : undefined;
  const extra = { ...(toolExe ? { executable: toolExe } : {}), ...(userShell ? { userShell } : {}) };
  if (base === "zsh") return { kind: "posix", variant: "zsh", ...extra };
  if (base === "bash") return { kind: "posix", variant: "bash", ...extra };
  return { kind: "posix", variant: "posix", ...extra };
}

/** Concise system-prompt rule for the detected active shell. */
export function activeShellPromptLine(shell: ActiveShell): string {
  const userNote = shell.userShell ? `; user shell ${shell.userShell}` : "";
  switch (shell.variant) {
    case "zsh":
      if (shell.executable && shellBasename(shell.executable) !== "zsh") {
        const toolName = shellBasename(shell.executable);
        return `Environment: POSIX (${toolName}; user shell zsh). The bash tool runs ${toolName} syntax with forward slashes and &&/|| chaining.`;
      }
      return "Environment: POSIX (zsh). The bash tool runs zsh syntax with forward slashes and &&/|| chaining.";
    case "bash":
      return `Environment: POSIX (bash${userNote}). The bash tool runs bash syntax with forward slashes and &&/|| chaining.`;
    case "posix":
      return `Environment: POSIX shell (sh${userNote}). Use POSIX syntax with forward slashes and &&/|| chaining.`;
  }
}

export function shellPromptLine(_kind: ShellKind): string | undefined {
  return undefined;
}
