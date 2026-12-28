# free-pi-cli

FreePi terminal coding agent, written in Zig. Lightweight native binary, instant startup, low CPU/RAM.

## Install

No Node, no Bun. The installer fetches this repo, builds the Zig binary and installs `free-pi-cli`:

```sh
curl -fsSL https://raw.githubusercontent.com/randomuser21-lab/free-pi-cli-minimal/main/install.sh | bash
```

Then run `free-pi-cli` (or `free-pi-cli login free-pi` for a GitHub device sign-in).
The installer needs `git`, `curl`, `tar`; if Zig 0.16 is not installed it downloads Zig 0.16 into `~/.cache/free-pi-cli-zig` and verifies its SHA-256.
The source is cached in `~/.cache/free-pi-cli-src`; rerun the same command to update.
Install folder: `$FREEPI_INSTALL_DIR`, else the folder of an existing `free-pi-cli` on `PATH`, else `/usr/local/bin` if writable, else `~/.local/bin`.

Build from source:

```sh
zig build                       # ReleaseFast by default
zig build -Doptimize=Debug      # debug build
./zig-out/bin/free-pi-cli --help
```

## Quick start

FreePi is the default provider. On the first run in a terminal, `free-pi-cli` asks for consent and starts a guest session automatically; `free-pi-cli login free-pi` signs in with GitHub for the larger daily allowance.

Other providers use `~/.piz/auth.json`, `~/.piz/models.json`, or `<PROVIDER>_API_KEY`:

```json
{ "deepseek": { "type": "api_key", "key": "sk-..." } }
```

```sh
cd ~/your-project
free-pi-cli                 # interactive, new session
free-pi-cli -c              # continue the latest session in this directory
free-pi-cli -p "explain the build"   # one-shot print mode
echo "summarize this file" | free-pi-cli -p
free-pi-cli doctor          # check config, network, git
```

Permissions: `-x` (default, full access), `--ask` (ask before mutating/shell tools), `-r` (read-only). In print mode, `--ask` refuses tools that need confirmation.

## Ads and credits

On FreePi, the CLI shows a fixed ad banner above the editor and a credits line in the footer. Ad context is only sent after consent, is redacted for secrets, and is never sent for conversations on your own API key. `FREEPI_NO_GRAVITY_PIXEL=1` disables the Gravity pixel and ad context.

## Slash commands

`/help` lists everything. Main ones: `/login`, `/logout`, `/model`, `/permissions`, `/think`, `/theme`, `/new`, `/sessions`, `/resume`, `/fork`, `/tree`, `/undo`, `/redo`, `/compact`, `/plan`, `/queue`, `/memory`, `/usage`, `/status`, `/doctor`, `/diff`, `/log`, `/branch`, `/reload`, `/jobs`, `/find`, `/paste`, `/refresh`, `/copy`, `/export`, `/dump`, `/clear`, `/quit`.

## Documentation

Start at [docs/index.md](docs/index.md).

| | |
|---|---|
| [Usage](docs/usage.md) | Interactive mode, print mode, CLI, slash commands, keys |
| [Tools](docs/tools.md) | Oppi tools, prompt, limits and permissions |
| [Configuration](docs/configuration.md) | Config files, providers, FreePi auth, environment |
| [Sessions](docs/sessions.md) | Session files, resume/fork/undo, compaction |
| [Architecture](docs/architecture.md) | Modules, threads, main loop, ads pipeline |
| [Modules](docs/modules.md) | Module rules and test layout |
| [Benchmarks](docs/benchmarks.md) | Measured footprint and startup |

## Relationship to pi and Oppi

FreePi ports [Oppi](https://github.com/huggingface/oppi), Hugging Face's Pi plugin: the four tools (`bash`, `read`, `edit`, `write`), their argument aliases and result shaping, and Oppi's exact system prompt. Settings: `OPPI_BASH_TIMEOUT` (default 300 s), `OPPI_MAX_OUTPUT_CHARS` (default 12000), `OPPI_OUTPUT_DIR` (default `/tmp/oppi-output`). Tool behavior follows Oppi/Pi: no workspace confinement, `bash` inherits the full environment, and the Oppi prompt is always used.

The config directory is `~/.piz` and is not shared with pi. `settings.json`, `auth.json`, `models.json` and `AGENTS.md` formats are compatible with pi and can be copied from `~/.pi/agent`; session files are not (see [Sessions](docs/sessions.md)).

## Development

```sh
zig build test                  # unit + e2e tests
zig fmt build.zig src/
```

## License

[Apache-2.0](LICENSE). Copyright 2026 telagod.

Rewritten from [pi](https://github.com/earendil-works/pi) (MIT, Copyright (c) 2025 Mario Zechner). Upstream notice in [NOTICE](NOTICE). Independent implementation, no verbatim copied code.
