import { describe, expect, test } from "bun:test";
import { activeShellPromptLine, detectActiveShell } from "../src/active-shell";

describe("active shell detection", () => {
  test("Linux bash and macOS zsh keep exact prompt text", () => {
    const linux = detectActiveShell({
      platform: "linux",
      env: { SHELL: "/bin/bash" },
      bashPath: () => "/bin/bash",
    });
    expect(linux).toEqual({ kind: "posix", variant: "bash", executable: "/bin/bash" });
    expect(activeShellPromptLine(linux)).toBe(
      "Environment: POSIX (bash). The bash tool runs bash syntax with forward slashes and &&/|| chaining.",
    );

    const mac = detectActiveShell({
      platform: "darwin",
      env: { SHELL: "/bin/zsh" },
      bashPath: () => "/bin/bash",
    });
    expect(mac.variant).toBe("bash");
    expect(mac.userShell).toBe("zsh");
    expect(activeShellPromptLine(mac)).toContain("POSIX (bash; user shell zsh)");
    expect(activeShellPromptLine(mac)).toContain("bash syntax");

    const zsh = detectActiveShell({
      platform: "darwin",
      env: { SHELL: "/bin/zsh" },
      shellPath: "/bin/zsh",
    });
    expect(zsh.variant).toBe("zsh");
    expect(activeShellPromptLine(zsh)).toContain("POSIX (zsh)");
    expect(activeShellPromptLine(zsh)).toContain("zsh syntax");
  });

  test("Linux under WSL keeps the /mnt/c and wslpath hint", () => {
    const wsl = detectActiveShell({
      platform: "linux",
      env: { WSL_DISTRO_NAME: "Ubuntu", SHELL: "/bin/bash" },
      bashPath: () => "/bin/bash",
    });
    expect(wsl).toEqual({ kind: "posix", variant: "wsl", executable: "/bin/bash" });
    const line = activeShellPromptLine(wsl);
    expect(line).toContain("Linux (WSL)");
    expect(line).toContain("/mnt/c/");
    expect(line).toContain("wslpath");
  });

  test("unknown shell falls back to the POSIX sh rules", () => {
    const sh = detectActiveShell({
      platform: "linux",
      env: { SHELL: "/bin/dash" },
      bashPath: () => "/bin/dash",
    });
    expect(sh.variant).toBe("posix");
    expect(activeShellPromptLine(sh)).toBe(
      "Environment: POSIX shell (sh). Use POSIX syntax with forward slashes and &&/|| chaining.",
    );
  });
});
