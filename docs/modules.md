# Module rules

Each module has one responsibility and keeps its tests next to it or in the module's test block. See [Architecture](architecture.md) for the main loop and threading model.

## General rules

1. **Tests live with the module**: unit tests are in the same file or a sibling test file; `zig build test` runs `core`, `tui` and `app` test binaries.
2. **No hidden global state**: process-wide state is explicit (`util.environ_map`, `httpc.ClientPool`, `ads_ui.Pending`, `App` fields).
3. **Threads**: `app.alloc` is main-thread only. Worker/background threads use their own arena and copy results back under a mutex or through atomics. Never call TUI methods while holding `Tui.mutex`.
4. **Secrets**: never log or send credentials. Ad context always goes through `ads/secret.zig`. `bash` inherits the full process environment, like Oppi/Pi.
5. **Errors**: user-facing errors say what to do next; `util.debugCatch` records best-effort failures.

## Modules

| Module | Responsibility |
|---|---|
| `main.zig` | CLI parsing, `App` state, interactive startup, credits/git background threads, ad lifecycle |
| `app_worker.zig` | worker thread, input submission, queue, `!cmd`, login/logout |
| `app_views.zig`, `app_pickers.zig` | session views, status/doctor/diff/usage, pickers |
| `cmd_slash.zig` | slash command dispatch |
| `cmd_print.zig` | print mode (`-p`, `-a`, output formats) |
| `cmd_login.zig`, `freepi_auth.zig` | provider login, FreePi device flow, consent, guest session, logout |
| `agent.zig` | agent loop, tool execution, permissions, compaction hooks, Oppi prompt/context wiring |
| `ai.zig`, `ai_*.zig` | OpenAI-compatible client, SSE/JSON parsing, headers, thinking |
| `httpc.zig` | shared HTTP client, retries, SSE stream reader |
| `tools*.zig` | Oppi tools `bash`/`read`/`edit`/`write`, argument aliases, result shaping; internal search/multi_edit/skill helpers remain for tests |
| `session.zig` | JSONL sessions, mirror metadata, undo/fork/compaction rewrite |
| `config.zig` | `~/.piz` config, providers, auth, settings |
| `catalog.zig` | FreePi `/client-version` catalogue with cache and timeout |
| `compress.zig` | ingress shaping and context-usage footer (skipped for Oppi tools) |
| `ads/*.zig` | ads API, secret redaction, Gravity pixel, meter, credits, notices |
| `ads_ui.zig`, `ad_context.zig` | background ad fetch/impression, ad context builder |
| `tui*.zig` | terminal UI: layout, input, rendering, footer, measure |
| `util.zig` | paths, env, JSON helpers, UTF-8, clipboard, process helpers, Pi-style context-file loading |
| `fff.zig`, `rg.zig` | file index and ripgrep fast path |
| `system_prompt.zig` | exact Oppi system prompt + context files |
| `unicode_nfkc.zig` | generated Unicode NFKC tables used by `edit` fuzzy matching |
