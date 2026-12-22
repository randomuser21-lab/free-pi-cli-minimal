# free-pi-cli-minimal

Minimal fork of Freepi's terminal coding agent (`free-pi-cli`). The provider,
sign-in, ads and the daily free allowance are kept; non-essential features were
removed.

## Install

No npm, no Node. The installer clones this repo with `git` and builds a
standalone binary with [Bun](https://bun.sh) (installed automatically if
missing):

```sh
curl -fsSL https://raw.githubusercontent.com/randomuser21-lab/free-pi-cli-minimal/main/install.sh | bash
```

Then run `free-pi-cli`.

- The source is cached in `~/.cache/free-pi-cli-src`; run the same command
  again to update and rebuild.
- Builds are cached in `~/.cache/free-pi-cli-build` by commit, platform, Bun
  version, build mode and patch version; reinstalling the same commit skips
  install, patches, compilation and asset copy. Concurrent installs serialize
  on a cache lock, and old entries unused for 30 days or stale temp dirs are
  pruned automatically. Override with `$FREEPI_BUILD_CACHE`.
- The default build uses Bun `--aot` (faster startup, lower CPU/RAM; about 18 s
  to compile). Set `FREEPI_FAST=1` (or `FREEPI_AOT=0`) to use the fast
  `--minify --splitting` fallback build instead. Compiled binaries disable
  Bun's cwd `bunfig.toml`/`.env` autoload and the SDK's relative image-resize
  worker path.
- Install folder: `$FREEPI_INSTALL_DIR` if set, else the folder of an existing
  `free-pi-cli` on `PATH`, else `/usr/local/bin` if writable, else
  `~/.local/bin`.
- Supported: Linux and macOS (x64 and arm64).
- Preinstalled tools: `rg` and `fd` are linked into `~/.free-pi/agent/bin` when
  the system has them; otherwise pinned GitHub releases are downloaded and
  checked against SHA-256 digests before use.

## Usage

```sh
free-pi-cli                 # start the agent
free-pi-cli -c              # resume the last session in this folder
free-pi-cli --session <id>  # resume a specific session
free-pi-cli --new           # start a new session
free-pi-cli --model <id>    # start on a model and keep it as default
free-pi-cli logout          # sign out
free-pi-cli mcp <command>   # manage your own MCP servers
free-pi-cli --help
```

On first run you accept the terms and sign in on freepi.ai. Settings and your
sign-in live in `~/.free-pi/agent`.

## Removed from the upstream CLI

- Self-update (`/update`, auto-update on launch)
- `/whats-new`
- Secret Shield
- `/feedback` and `/bug` reports
- `/import` and `--import`
- `/redeem`, `/usage`, `/buy-credits`
- Theme selection: the CLI always uses the built-in `dark.json` theme (`Theme` is gone from `/settings`)
- `/undo` checkpoints (shadow git refs)
- `/todos` task list tool and widget
- Loop-guard circuit breaker and its 40-turn/3-compaction "Continue?" prompts

## Development

```sh
bun install
bun run lint
bun test --parallel
bun run typecheck
bun run build
```

`bun run lint:fix` applies Biome formatting and safe lint fixes.

## Links

- Website: https://freepi.ai
- Terms: https://freepi.ai/terms
- Privacy: https://freepi.ai/privacy
