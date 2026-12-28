# free-pi-cli

FreePi terminal coding agent, written in Zig. Lightweight native binary, instant startup, low CPU/RAM.

## 安装

No Node, no Bun. The installer fetches this repo, builds the Zig binary and installs `free-pi-cli`:

```sh
curl -fsSL https://raw.githubusercontent.com/randomuser21-lab/free-pi-cli-minimal/main/install.sh | bash
```

Then run `free-pi-cli` (or `free-pi-cli login free-pi` for a GitHub device sign-in).
The installer needs `git`, `curl`, `tar`; if Zig 0.16 is not installed it downloads Zig 0.16 into `~/.cache/free-pi-cli-zig`.
The source is cached in `~/.cache/free-pi-cli-src`; rerun the same command to update.
Install folder: `$FREEPI_INSTALL_DIR`, else the folder of an existing `free-pi-cli` on `PATH`, else `/usr/local/bin` if writable, else `~/.local/bin`.

                # 默认 ReleaseFast;调试传 -Doptimize=Debug
./zig-out/bin/piz --help
```

## 快速开始

密钥写 `~/.piz/auth.json`,或 `DEEPSEEK_API_KEY` / `ANTHROPIC_API_KEY` / `<PROVIDER>_API_KEY`:

```json
{ "deepseek": { "type": "api_key", "key": "sk-..." } }
```

```bash
cd ~/your-project
piz                       # 交互,默认新会话
piz -c                    # 续载该目录最近一次会话
piz -p "解释构建流程"     # 一次性问答
echo "总结这个文件" | piz -p
piz web                   # 本地 Web UI
piz doctor                # 体检:配置、沙箱、联网、git
```

权限三档:默认全权(`-x`)、`--ask` 逐项问、`-r` 只读。`--sandbox workspace` 把 bash 关进 bwrap。`--plugin lsp` 本次开启可选插件;持久写 `~/.piz/settings.json` 的 `plugins` 数组。

## 生态与扩展

三面机制,皆可免编译:

- **JS/TS 扩展**:内嵌 QuickJS-ng,`~/.piz/extensions/` 与项目 `.piz/extensions/` 启动即装,pi 式写法直跑(见下)。
- **资源包**:`piz pkg install <目录|git-url|name@marketplace>` 装 skills/prompts/AGENTS.md/前端插件,Git 仓库即 registry。
- **Web 前端插件**:SDK v1——slots、`renderTool`、storage、事件总线。

```ts
// ~/.piz/extensions/hello.js
export default function (pi: any) {
  pi.registerCommand("hello", { handler: (a: string) => "hi " + a });
  pi.registerTool({ name: "rand", description: "随机数", schema: {},
    execute: async () => String(Math.random()) });
  pi.on("agent_end", (e: any) => console.log?.(e.text));
}
```

ESM `import "./dep.mjs"`、TS 类型剥离、async handler、`pi.readFile/exec/fetch` 同步原语、TUI `/reload` 热重载。示例:[hello-tool.js](examples/extensions/)、[skill-pack](examples/skill-pack/)、[web-plugin](examples/web-plugin/)。全貌见 [生态](docs/ecosystem.md)。

## 文档

从 [docs/index.md](docs/index.md) 开始。

| | |
|---|---|
| [Usage](docs/usage.md) | 交互、斜杠命令、CLI、键位 |
| [Tools](docs/tools.md) | 核心工具与可选扩展 |
| [Configuration](docs/configuration.md) | 配置、provider、认证 |
| [Web UI](docs/web-ui.md) | `piz web`、鉴权、HTTP、前端架构 |
| [Plugins](docs/plugins.md) | 内置插件、钩子 |
| [Packages](docs/packages.md) / [生态](docs/ecosystem.md) | 资源包规约 / 装包、写包、分发 |
| [JS 扩展](docs/extensions-js.md) | QuickJS 窄桥:ESM/import/TS/async、fs/fetch、热重载 |
| [Benchmarks](docs/benchmarks.md) | 占用实测全表 |
| [Architecture](docs/architecture.md) | 模块、主链路、并发、Zig 0.16 |

## 与 pi 的关系

配置目录是 `~/.piz`,不与 pi 共用。`settings.json` / `auth.json` / `models.json` / `AGENTS.md` 格式兼容,可以从 `~/.pi/agent` 拷过来;会话文件格式不兼容(见 [Sessions](docs/sessions.md#会话格式与-pi-的差异))。

piz 做了 pi 明确不做的事:权限门、`/plan`、todo、任务委托、LSP、本地 Web UI。认 API key,也接 OpenRouter PKCE 与 Codex/xAI device-code;Claude Pro / ChatGPT Plus 订阅 OAuth 未接。

## 开发

```bash
zig build test            # 389 测试
zig fmt src build.zig
```

改并发或委派前读 [Architecture](docs/architecture.md) 的约束;各模块禁则见 [modules.md](docs/modules.md)。改前端只动 `src/webui/*.ts`,`zig build web` 重产 `webui.js` 后再全量构建(嵌件陷阱,详见 web-ui.md#前端架构)。

## 许可证

[Apache-2.0](LICENSE)。Copyright 2026 telagod。

重写自 [pi](https://github.com/earendil-works/pi)(MIT,Copyright (c) 2025 Mario Zechner)。上游声明在 [NOTICE](NOTICE)。独立实现,没有逐字拷贝的代码。
