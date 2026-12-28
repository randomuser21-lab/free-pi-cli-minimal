# Architecture

`free-pi-cli` is a single native binary built from three Zig modules:

- `core` (`src/core.zig`): agent loop, AI client, tools, sessions, config, ads.
- `tui` (`src/tui.zig`): terminal UI, layout, input, rendering.
- `app` (`src/main.zig`): CLI entry point, interactive app state, print mode.

## Main loop

1. `main.zig` parses options, loads `~/.piz` config, runs the FreePi catalogue check (only when FreePi is the selected provider, cached for 1 h, 1.5 s timeout), and ensures a FreePi session (consent + guest) when no key is present.
2. Interactive mode builds an `Agent` (`src/agent.zig`) and a `Tui` (`src/tui.zig`), then runs the TUI loop. Input is handled on the main thread; each user message spawns a worker thread (`app_worker.zig`) that runs `Agent.send`.
3. The worker streams model output through callbacks (`on_text`, `on_reasoning`, `on_tool_start`, `on_tool_end`, `on_turn_end`, `on_notice`, `on_require_permission`, `on_abort`, `on_connect`). Callbacks append to the TUI under its mutex and mark the frame dirty.
4. Tools run with bounded parallelism (up to 8 worker threads) after a serial preflight (permissions, tool lookup). Each tool call gets its own arena; only the result is copied into the session allocator.
5. Messages are persisted immediately through `Agent.on_message` (`Session.append`), including partial replies and errors. Compaction rewrites the session file.

## Threads and shared state

- Main thread: TUI input, rendering, ad consumption, credits/git-status application, session changes.
- Worker thread: one turn at a time (`worker_active` is reserved before spawning). Queued messages are delivered between turns.
- Background threads: `/ads/next` fetch (`ads_ui.zig`), ad impression + Gravity pixel (`ads_ui.spawnImpression`), `GET /me` (`main.zig` credits thread), `git status` (`main.zig` git thread), model catalogue sync, Gravity session reporting, `!cmd` shell runs.
- Shared state crosses threads through atomics and mutex-protected slots; `app.alloc` is only touched on the main thread (background threads use their own arenas and copy results back).

## HTTP

`httpc.zig` keeps a process-wide `std.http.Client` (connection pool, keep-alive) and never follows redirects. Requests advertise `accept-encoding: identity`; SSE lines are read with an extensible buffer (16 MB cap). Retryable statuses are 429/500/502/503/504; a 429 carrying a terminal error code (`daily_cap`, `guest_allowance`, …) is returned without retrying. `ads/api.zig` uses its own shared keep-alive client for `/me`, `/ads/next`, impressions and telemetry.

## Ads pipeline

- `ads/secret.zig` redacts credentials from ad context; `ad_context.zig` builds the context from the latest user/assistant pair and returns `none` when the pair or run is private.
- `App.beginUserMessage` is the single entry point for a new user message (normal input, queued messages, `/redo`, `/plan`, `!cmd`): it starts a new turn id, sets the BYO flag, and requests one banner ad. The launch ad is reused for the first message when it is still fresh and for the same account.
- `ads_ui.zig` numbers requests and keeps only the newest response; stale responses (older sequence or different turn id) are dropped.
- `App.consumeAd` paints the banner above the editor, notes the rendered ad token, then sends the Gravity pixel and `POST /ads/impression` in the background.
- `ads/gravity.zig` ports the Gravity pixel protocol: `attribution.json` (visitor id, click ids), `session.json` (session id, page history), `POST /track/gr-session`, and device fields in the base64url context header.
- `ads/meter.zig` turns `/me` into the footer credits line, low-credit/refill cards and notices.

## TUI layout

`measureBottom` computes the bottom pane (working indicator, permission prompt, pickers, fixed ad banner, composer, footer). The transcript and bottom pane are rendered as one scrollable document; the frame buffer is reused. Terminal size is re-read periodically and the ad banner is re-rendered at the new width.

## Build and tests

`zig build` produces `zig-out/bin/free-pi-cli` in ReleaseFast by default (`-Doptimize=Debug` for a debug build). `zig build test` runs three Debug test binaries (`core`, `tui`, `app`) including end-to-end tests that spawn the built binary against a local mock provider.
