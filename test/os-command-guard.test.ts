import { describe, expect, test } from "bun:test";
import type { ExtensionAPI, ToolCallEvent, ToolCallEventResult } from "@earendil-works/pi-coding-agent";
import { createToolGuardExtension, destructiveOsCommandReason } from "../src/tool-guard";

describe("destructiveOsCommandReason — positive high-impact OS commands", () => {
  test.each([
    ["fdisk /dev/sda", "disk partitions"],
    ["wipefs -a /dev/sdb", "disk partitions"],
    ["diskutil eraseDisk APFS Data /dev/disk2", "disk or volume"],
    ["adb uninstall com.example.app", "adb"],
    ["adb -s emulator-5554 uninstall com.example.app", "adb"],
    ["adb shell pm disable-user --user 0 com.android.phone", "adb shell pm"],
    ['adb shell "pm disable-user --user 0 com.android.phone"', "adb shell pm"],
    ["pm disable-user 0 com.example.app", "Android package"],
    ["fastboot flash boot boot.img", "fastboot"],
    ["docker system prune -a", "Docker"],
    ["docker system prune --all --force", "Docker"],
    ["docker system prune -af", "Docker"],
    ["docker system prune --volumes", "Docker"],
    ["docker volume prune", "Docker volumes"],
    ["docker volume prune -f", "Docker volumes"],
    ["dd if=/dev/zero of=/dev/sda bs=1M", "dd"],
    ["sudo dd if=image.iso of=/dev/disk2", "dd"],
    ["mkfs.ext4 /dev/sdb1", "filesystem"],
    ["mkfs -t xfs /dev/nvme0n1", "filesystem"],
    ["sudo /sbin/mkfs.vfat /dev/sdc1", "filesystem"],
    ["iptables -F", "firewall"],
    ["iptables -t nat --flush", "firewall"],
    ["ip6tables -F", "firewall"],
    ["nft flush ruleset", "firewall"],
    ["ufw reset", "firewall"],
    ["pfctl -F all", "firewall"],
    ["shutdown -h now", "shuts down or reboots"],
    ["reboot", "shuts down or reboots"],
    ["poweroff", "shuts down or reboots"],
    ["systemctl reboot", "shuts down or reboots"],
    ["format /dev/sdb1", "formats a disk"],
    ["rm -rf /", "recursively deletes"],
    ["rm -rf ~", "recursively deletes"],
    ["rm -rf $HOME", "recursively deletes"],
    ["rm -rf /Users", "recursively deletes"],
    ["rm -rf /home", "recursively deletes"],
    ["rm -rf /Applications", "recursively deletes"],
    ["rm -rf /Library", "recursively deletes"],
    ["rm -rf /opt", "recursively deletes"],
    ["parted -s /dev/sda mklabel gpt", "disk partitions"],
    ["sudo env FOO=1 bash -c 'echo ok && iptables -F'", "firewall"],
    ["ls -la && reboot", "shuts down or reboots"],
    ["echo it\\'s && reboot", "shuts down or reboots"],
    ["echo $(rm -rf /)", "recursively deletes"],
    ["$( rm -rf / )", "recursively deletes"],
    ["echo `reboot`", "shuts down or reboots"],
    ["( rm -rf / )", "recursively deletes"],
    ['echo "$(iptables -F)"', "firewall"],
    ["echo $(echo $(reboot))", "shuts down or reboots"],
    ["rm -rf /home/*", "recursively deletes"],
    ["rm -rf /usr/*", "recursively deletes"],
    ["rm -rf /etc/*", "recursively deletes"],
  ])("flags %s", (command, expectedNeedle) => {
    const match = destructiveOsCommandReason(command);
    expect(match).toBeDefined();
    expect(match!.reason.toLowerCase()).toContain(expectedNeedle.toLowerCase());
  });
});

describe("destructiveOsCommandReason — friction-free normal dev commands", () => {
  test.each([
    "git status",
    "git push origin feat/p22-local-agent-polish",
    "git log -n 10 --oneline",
    "npm install",
    "npm test",
    "npm run format",
    "npm run build",
    "bun test packages/cli/test/tool-guard.test.ts",
    "bun run typecheck",
    "pytest -q",
    "pytest -k format",
    "python -m pytest tests/",
    "cargo test",
    "cargo build --release",
    "cargo fmt --check",
    "docker ps",
    "docker ps -a",
    "docker build -t freepi-app .",
    "docker logs --tail 50 web",
    "docker images",
    "docker exec -it web sh",
    "docker compose up -d",
    'rg "iptables -F" src/',
    'echo "never run dd if=/dev/zero or mkfs"',
    "rm -rf dist",
    "rm -rf node_modules/.cache",
    "rm -rf /tmp/freepi-test-scratch",
    "dd if=/dev/urandom of=./x.bin bs=1024 count=1",
    "dd if=/dev/zero of=/dev/null bs=1M count=10",
    "parted /dev/sda print",
    "iptables -L -n",
    "fdisk -l",
    "adb devices",
    "adb logcat -d",
    "adb install app-debug.apk",
    "./format.sh --check",
    "prettier --write src/",
    "echo '$(reboot)'",
  ])("allows %s without confirmation", (command) => {
    expect(destructiveOsCommandReason(command)).toBeUndefined();
  });
});

const cmd = "docker system prune -a";

describe("createToolGuardExtension — destructive OS command confirmation", () => {
  type Handler = (
    event: ToolCallEvent,
    ctx: unknown,
  ) => ToolCallEventResult | undefined | Promise<ToolCallEventResult | undefined>;

  function setup() {
    let handler!: Handler;
    const ext = createToolGuardExtension({
      baseUrl: "https://api.test",
      getToken: () => "jwt",
      allowedTools: ["bash", "read"],
    }) as { factory: (pi: ExtensionAPI) => void };
    ext.factory({
      on: (name: string, h: Handler) => {
        if (name === "tool_call") handler = h;
      },
    } as unknown as ExtensionAPI);
    return handler;
  }

  function bashEvent(command: string): ToolCallEvent {
    return {
      type: "tool_call",
      toolCallId: "call-os-1",
      toolName: "bash",
      input: { command },
    } as unknown as ToolCallEvent;
  }

  test("interactive mode: prompts with exact command and brief risk reason, allows when confirmed", async () => {
    const handler = setup();
    const prompts: Array<{ title: string; message: string }> = [];
    const result = await handler(bashEvent(cmd), {
      cwd: process.cwd(),
      hasUI: true,
      ui: {
        confirm: async (title: string, message: string) => {
          prompts.push({ title, message });
          return true;
        },
      },
    });
    expect(result).toBeUndefined();
    expect(prompts).toHaveLength(1);
    expect(prompts[0]!.title).toContain("Confirm");
    expect(prompts[0]!.message).toContain(cmd);
    expect(prompts[0]!.message).toContain("Risk:");
  });

  test("interactive mode: blocks when user declines confirmation", async () => {
    const handler = setup();
    const result = await handler(bashEvent(cmd), {
      cwd: process.cwd(),
      hasUI: true,
      ui: { confirm: async () => false },
    });
    expect(result?.block).toBe(true);
    expect(result?.reason).toContain("declined");
    expect(result?.reason).toContain(cmd);
  });

  test("interactive mode: fails closed if confirm dialog throws", async () => {
    const handler = setup();
    const cmd = "iptables -F";
    const result = await handler(bashEvent(cmd), {
      cwd: process.cwd(),
      hasUI: true,
      ui: {
        confirm: async () => {
          throw new Error("dialog aborted");
        },
      },
    });
    expect(result?.block).toBe(true);
    expect(result?.reason).toContain("Blocked");
  });

  test("non-interactive mode (hasUI: false): fails closed without calling confirm", async () => {
    const handler = setup();
    let confirmed = false;
    const cmd = "mkfs.ext4 /dev/sdb1";
    const result = handler(bashEvent(cmd), {
      cwd: process.cwd(),
      hasUI: false,
      ui: {
        confirm: async () => {
          confirmed = true;
          return true;
        },
      },
    });
    expect(confirmed).toBe(false);
    expect(result).toEqual({
      block: true,
      reason: expect.stringContaining("non-interactive mode"),
    });
    expect((result as ToolCallEventResult).reason).toContain(cmd);
  });

  test("normal dev commands return undefined synchronously without prompting", () => {
    const handler = setup();
    let confirmed = false;
    for (const cmd of ["git status", "bun test", "docker ps", "cargo build", "npm test", "pytest"]) {
      const result = handler(bashEvent(cmd), {
        cwd: process.cwd(),
        hasUI: true,
        ui: {
          confirm: async () => {
            confirmed = true;
            return true;
          },
        },
      });
      expect(result).toBeUndefined();
    }
    expect(confirmed).toBe(false);
  });
});
