# free-pi-cli-minimal

Minimal fork of Freepi's terminal coding agent (`free-pi-cli`). The provider,
sign-in, ads and the daily free allowance are kept; non-essential features were
removed. Performance work focuses on using the agent: fast tools, a responsive
TUI and low memory during sessions.

## Install

No npm, no Node. The installer clones this repo with `git` and builds a
standalone binary with [Bun](https://bun.sh) and the Rust helpers from pinned
source with Cargo (both installed automatically if missing). Builds use an
optimized release profile with fat LTO and `target-cpu=native`, so installation
is slower but native tools are tuned for the current machine:

```sh
curl -fsSL https://raw.githubusercontent.com/randomuser21-lab/free-pi-cli-minimal/main/install.sh | bash
```

Then run `free-pi-cli`. Build time is not a priority: the installer favors a
complete, verified and efficient installed runtime.

- The source is cached in `~/.cache/free-pi-cli-src`; run the same command
  again to update and rebuild.
- Install folder: `$FREEPI_INSTALL_DIR` if set, else the folder of an existing
  `free-pi-cli` on `PATH`, else `/usr/local/bin` if writable, else
  `~/.local/bin`.
- Supported: Linux and macOS (x64 and arm64).
- Native helpers: `rg`, `fd`, `rtk` and the `fff` native library are compiled
  locally from pinned tagged source into `~/.free-pi/agent/bin` and the runtime.
  If Cargo/Rust cannot be installed or a source build fails, the installer falls
  back to a valid system tool or a SHA-256-verified pinned release. Set
  `FREEPI_SOURCE_TOOLS=0` to skip local compilation. `rtk` rewrites common bash
  commands for shorter output (disable with `FREEPI_RTK=0` or `RTK_DISABLED=1`).

## Usage

```sh
free-pi-cli                 # start the agent
free-pi-cli -c, --resume    # resume the last session in this folder
free-pi-cli --session <id>  # resume a specific session (also --session=<id>)
free-pi-cli --new           # start a new session
free-pi-cli --model <id>    # start on a model and keep it as default (also --model=<id>)
free-pi-cli --device-login  # sign in with a GitHub device code
free-pi-cli logout          # sign out everywhere (revokes server-side, then clears the token)
free-pi-cli mcp <command>   # manage your own MCP servers
free-pi-cli --version       # print the CLI version (also -v)
free-pi-cli --help          # show help (also -h or help)
```

Environment: `FREEPI_BASE_URL` (override the backend URL), `FREEPI_DEVICE_LOGIN=1`,
`FREEPI_NO_GRAVITY_PIXEL=1`, `FREEPI_RTK=0`/`RTK_DISABLED=1` (disable bash output
rewriting), `FREEPI_SOURCE_TOOLS=0` (skip local Rust helper builds in the installer),
`FREEPI_FFF=0` (disable the fff grep/find backend), `FREEPI_NO_INTRO=1`
(skip the first-run intro), `FREEPI_KEEP_ENV_PROVIDERS=1` (show your own
environment providers in `/model`), `FREEPI_FAST=1`/`FREEPI_AOT=0` (installer
build fallback). Installer knobs: `FREEPI_INSTALL_DIR`, `FREEPI_SRC_DIR`,
`FREEPI_REPO_URL`, `FREEPI_BRANCH`, `FREEPI_BUN_VERSION`,
`FREEPI_BUILD_CACHE`.

On first run you accept the terms and start a short guest trial; you can sign in on freepi.ai at any time (run `/login` or start the browser sign-in). Settings and your
sign-in live in `~/.free-pi/agent`. Inside a session, `/usage` shows your
remaining allowance and credits.

## Removed from the upstream CLI

- Self-update (`/update`, auto-update on launch)
- `/whats-new`
- Secret Shield: secrets read from files or shell output are no longer redacted before being sent to the model. If your old `~/.free-pi/config.json` contains `"secretShield": true`, the CLI warns once at startup; remove that setting. `/secret-shield` is no longer a command.
- `/feedback` and `/bug` reports
- `/import` and `--import`
- `/share` session links
- `/redeem` and `/buy-credits`
- Referral and campaign attribution (`--ref`, `--src`, `attribution.json`)
- Theme selection: the CLI always uses the built-in `dark.json` theme (`Theme` is gone from `/settings`)
- `/undo` checkpoints (shadow git refs)
- `/todos` task list tool and widget
- Personal API keys (`/connect`), Hive/sub-agents, Agent Drive, mobile, media/vision tools, Freepi Sites, Telegram, `/goal`, `/invite`, `/referrals`, `/gift`, `/dashboard`, `/tos`, `/privacy-policy`, `/copy-code` and Windows support
- Secret-storage leftovers from older versions (`~/.free-pi/byo-credentials.json`, `agent-drive*.json`, `secret-vault.json`) stay on disk but remain blocked from model tools and redacted from tool output; remove them manually if you no longer need them

## Development

```sh
bun install
bun run lint
bun run test
bun run typecheck
bun run build
```

`bun run lint:fix` applies Biome formatting and safe lint fixes.

## Links

- Website: https://freepi.ai
- Terms: https://freepi.ai/terms
- Privacy: https://freepi.ai/privacy
