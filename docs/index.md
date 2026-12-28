# free-pi-cli documentation

free-pi-cli is a minimal terminal coding agent written in Zig, derived from [pi](https://github.com/earendil-works/pi). The core keeps only the main loop: message assembly → provider call → tool execution → compression. FreePi is the default provider, with ads and credits built in.

| Document | Contents |
|---|---|
| [Usage](usage.md) | Interactive mode, print mode, CLI options, slash commands, keys |
| [Tools](tools.md) | The built-in tools and workspace confinement |
| [Configuration](configuration.md) | `~/.piz` files, providers, FreePi auth, environment variables |
| [Sessions](sessions.md) | Session JSONL format, resume/fork/undo, compaction |
| [Architecture](architecture.md) | Modules, threads, main loop, ads pipeline |
| [Modules](modules.md) | Module rules and test layout |
| [Benchmarks](benchmarks.md) | Measured footprint and startup |

## Quick facts

- Binary: `free-pi-cli` (built by `zig build`, ReleaseFast by default).
- Config directory: `~/.piz` (`PIZ_DIR` overrides it).
- Default provider: `free-pi` (`https://api.freepi.ai`); first run asks consent and starts a guest session.
- Other providers: `models.json` + `auth.json` or `<PROVIDER>_API_KEY`.
- Tools: `read`, `write`, `edit`, `multi_edit`, `bash`, `grep`, `find`, `ls`, `skill`.
- No web UI, no embedded JavaScript runtime, no package manager.
