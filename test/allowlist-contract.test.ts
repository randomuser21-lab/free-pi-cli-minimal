import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brandMcpSignIn, piMcpCliPath } from "../src/mcp-command";
import { ALLOWED_TOOL_NAMES, buildSettingsManager } from "../src/pi-launch";

describe("closed tool and settings contract (SB1)", () => {
  test("ALLOWED_TOOL_NAMES is the exact closed set", () => {
    expect([...ALLOWED_TOOL_NAMES]).toEqual([
      "read",
      "bash",
      "edit",
      "write",
      "grep",
      "find",
      "ls",
      "bg_output",
      "bg_stop",
      "bg_list",
      "web_search",
      "docs_lookup",
      "find_skill",
      "codemode",
      "tool_search",
    ]);
    expect(ALLOWED_TOOL_NAMES).not.toContain("ask_user");
    expect(ALLOWED_TOOL_NAMES).not.toContain("subagent");
    expect(ALLOWED_TOOL_NAMES).not.toContain("generate_image");
  });

  test("settings keep packages empty, quiet startup, dark fullscreen, and install telemetry off", () => {
    const agentDir = mkdtempSync(join(tmpdir(), "freepi-contract-"));
    try {
      const manager = buildSettingsManager(
        { baseUrl: "http://127.0.0.1:1", jwt: "j", agentDir, models: [{ id: "m", name: "M" }] },
        [{ id: "m", name: "M" }],
        true,
      ) as unknown as { globalSettings: Record<string, unknown> };
      const settings = manager.globalSettings;
      expect(settings.packages).toEqual([]);
      expect(settings.quietStartup).toBe(true);
      expect(settings.enableInstallTelemetry).toBe(false);
      expect(settings.tuiMode).toBe("fullscreen");
      expect(settings.theme).toBe("dark");
      expect(settings.defaultTools).toEqual(["read", "bash", "edit", "write", "grep", "find", "ls"]);
    } finally {
      rmSync(agentDir, { recursive: true, force: true });
    }
  });

  test("PI telemetry and pi version check stay disabled by env", () => {
    expect(process.env.PI_TELEMETRY).toBe("0");
    expect(process.env.PI_SKIP_VERSION_CHECK).toBe("1");
  });

  test("MCP OAuth sign-in is branded Freepi and the bundled CLI path exists", async () => {
    expect(piMcpCliPath()).toContain(join("extensions", "mcp", "cli.js"));
    await brandMcpSignIn();
    const { McpServerConnection } = await import("@freepi/pi-mcp-runtime");
    const proto = McpServerConnection.prototype as unknown as { oauthSettings(): { clientName?: string } };
    expect(proto.oauthSettings.toString()).toContain("Freepi");
  });
});
