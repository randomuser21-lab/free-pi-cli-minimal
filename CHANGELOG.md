# Changelog — fork minimal

Changes specific to `randomuser21-lab/free-pi-cli-minimal`, on top of upstream
`free-pi-cli` 0.6.45.

## Review fixes (0.6.46)

- `install.sh` now compiles the Rust helpers (`rg`, `fd`, `rtk`) and the `fff` native library from pinned tagged source on the install machine with an optimized release profile (`opt-level=3`, fat LTO, one codegen unit, `strip=symbols`, `-C target-cpu=native`), installs Rust via rustup when missing, and caches the locally built artifacts. System binaries and SHA-256-verified release assets remain fallbacks only; `FREEPI_SOURCE_TOOLS=0` opts out. Install cache version 21.
- Review-wave high fixes: bounded sign-in polling/retries and one sign-in at a time; consent text discloses Gravity and bumps the consent version to 5; ads, pixels and side/compaction requests stay out of ad context without explicit consent; provider prompts get `reasoning_effort: none` for `off` and keep `system` messages; tools now set `isError` and cap/sanitize untrusted web output; secret redaction covers more token families and crypto keys; session files are private (0600/0700); MCP config/CLI and runtime assets are hardened; `install.sh` protects user source dirs, publishes cache/runtime atomically and refreshes its build lock; CI validates the installer and runs the test suite; lockfile/shrinkwrap checks and offline-retryable SDK fixture downloads are restored.
- fff search now stays on ripgrep outside the root of a git repository, whenever a `.rgignore`/`.ignore` override exists on the path, and for patterns containing whitespace or `type:` tokens; it cannot skip parent `.gitignore` rules or hidden files anymore.
- The SDK bash backpressure grace timer ignores destroyed/ended streams, so a background process holding one pipe no longer blocks the tool call; SDK patch state now records a hash of `patch-sdk.ts` so stale patches are rejected (SDK patch revision 16 at that step); the final step below records the current revision and cache version.
- The bash tool no longer hangs on temp-file write errors (permanent stream error listener + `closeTempFile` rejection).
- `fff` search falls back to `rg`/`fd` on empty results (fresh writes, >10 MiB or UTF-16 files), and `find` only uses it for explicitly cased file globs; the grep fast path explicitly notes the 10 MiB/UTF-16 index limits, and fast-grep falls back for binary file targets and strips binary warnings cleanly.
- RTK rewriting is skipped for background jobs, output redirections and commands touching `.free-pi`, and the bash prompt explains how to get raw output with `RTK_DISABLED=1`.
- `web_search` and `docs_lookup` save the full uncapped text to a temporary file when truncated and report `details.truncation` to telemetry.
- Background shells send SIGKILL to the whole process group after the grace delay, force-close jobs whose detached descendant keeps pipes open, expose the shell exit code when only descendants remain, and no longer split UTF-8 characters across incremental `bg_output` reads.
- Session sidecars are invalidated on deletion and removed with deleted sessions, carry a chained checksum, and `--continue` picks the transcript with the newest recorded activity instead of file mtime.
- The launch ad is awaited briefly on the first message (bounded to 1.5 s), late `/me` responses are ignored when newer requests or a token switch supersede them, a failed `/me` is no longer cached for 2 s, and the compiled runtime bundles `libfff_c` with `FFF_C_LIB` pointing at it.
- `install.sh` wraps its body in `main`, pins/checks Bun, tracks downloaded tool versions, and copies this repository's `CHANGELOG.md` for `/changelog`; remaining runtime "pi" wording is rewritten.
- `edit` no longer loops forever when a fuzzy `oldText` normalizes to an empty string, and its diff line numbers stay correct when a blank line opens the context window.
- Compaction after the transcript file is deleted or replaced reads the new inode instead of a stale descriptor.
- Users migrating from Secret Shield get a one-time startup warning when `secretShield: true` or a legacy `secret-vault.json` is present, and `/secret-shield` is intercepted with a removal notice instead of being sent to the model as text. README documents that secrets are no longer redacted.
- Legacy `byo-credentials.json`, `agent-drive*.json` and `secret-vault.json` files are blocked from model tools and redacted from tool output again; `/connect` removal is documented.
- Version blocks and `upgrade_required` responses now print the working installer command and warn against npm/npx (upstream CLI without the FreePi provider).
- `/spend-bonus-credits ask|auto` restores control over saved-credit spending; `/btw` now uses the current JWT after `/login`, gates saved credits/large turns, refreshes the allowance and skips orphaned tool results after aborts.
- Skill helpers: every helper file (including `report-schema.json`) is extracted in the compiled binary, unknown helpers no longer make a whole guide unavailable, and the validators reject `:`/`\` in relative paths.
- `install.sh` never deletes an arbitrary `FREEPI_SRC_DIR` (marker + origin check), honors a changed `FREEPI_REPO_URL`, keeps the build lock while its PID is alive, and swaps the runtime only after the staged binary passes its check.
- Transcript windowing preserves OSC 133;A prompt markers (Ctrl+Up/Down works in long sessions), clamps scroll position after collapses, and keeps pinned error/sponsor rows when `/compact` is cancelled or fails.
- Paste watchdogs keep buffering as paste across a dropped end marker (no CR ever submits a partial prompt), and tmux csi-u control sequences inside pastes decode to real newlines before collapsing.
- Streaming markdown keeps lists, indented code, reference links, CRLF code blocks and emoji widths identical to the final render, and blocks that look like backtick fences with backticks in the info string are not misparsed.
- Count-only `/telemetry/byo-turn` pings are restored for runs that settle entirely on the user's own key (provider id only).
- Exact-match `edit` behavior is kept intentionally: visually similar but different text is no longer rejected as ambiguous.
- Added regression tests for credential/crypto detection, the slash-command/extension/tool allowlist contract, and the new SDK patches.
- Sign-in polling waits are bounded (1 s minimum, 300 s maximum, timer-overflow safe), a stale sign-in attempt can no longer overwrite a newer token, and the sign-in attempt window is 35 minutes.
- Conversations started on the user's own key (BYO) require explicit confirmation before `/compact`, `/tree` summaries or a resumed prompt sends their text to a FreePi model; side/summary requests opt out of ad context, and project `.pi/settings.json` cannot override fork-pinned security/UI keys.
- The tool guard unwraps `eval` and `su -c` payloads, covers `find`/`xargs`/`tar` credential access and quoted credential paths; the session reader materializes lazy transcript fields before an in-place truncation so sidecar reads keep the right inode; a model on the user's own key keeps its own title.
- Web tool responses are capped (512 KiB body, 64 KiB per field), control/bidi characters are stripped and sponsored links must match the allowed hosts; BIP39 recovery phrases are scanned in every window of a longer run and only after a wallet/seed label.
- Active shell detection now recognizes WSL, and the default-model cache writes its directory with `0700`.
- Removed dead code (`timp-mainnet-defaults.ts` and unused helpers) and trimmed the internal export surface.
- `install.sh` ignores its own source marker when checking the source checkout for dirty files.
- Tests cover npm 12's `npm pack` behavior and platform-specific optional dependencies; the renderer perf check is environment-stable.
- Security hardening: ad context and Gravity stay off in non-TTY/CI runs; the credential guard covers MCP OAuth and server config files; legacy credential files redact values only (provider-name keys no longer mask ordinary output); overlapping mnemonic spans are merged before redaction so trailing text survives; `find`/`xargs`/`tar` only trigger the credential guard inside the agent dir; recursive `rm` wildcards cover system roots; authenticated completion, reset and telemetry calls reject redirects.
- Runtime hardening: sidecar and SDK lazy transcript readers no longer keep transcript file descriptors open; startup guest/starter prompts abort on EOF/Ctrl-D instead of hanging; `/status` is registered; project `.pi/settings.json` only passes through default model/thinking keys; `/usage` sanitizes server-supplied strings and no longer reports 100% when the daily cap is zero; `/login` resets the cached allowance and updates the Gravity identity in place instead of starting a second pixel; duplicate startup branding/resilience calls and the leaked `process.exit` wrapper were removed.
- Build/install hygiene: `install.sh` fails closed when the source checkout cannot be inspected and downloads Bun over HTTPS/TLS only; CI pins Bun 1.5.0, validates `install.sh` syntax and drops the dead sandbox env; the shrinkwrap generator refuses to run without `node_modules` and `bun run shrinkwrap:update` exists; the test runner isolates and removes its temp directories, and `fffGlob` no longer reports a limit hit at exactly the limit. SDK patch revision 21, cache version 21.
- Low-severity review follow-ups: slow launch ads now request an ad for the first message, completion hooks explicitly opt out of ad context without consent, ad-context private-pair indexing is memoized and redaction runs on the full text, Gravity credit increases use neutral wording while keeping the footer balance, and the Gravity `newListener` watcher stays until the pixel start settles. Sign-in response bodies are drained, legacy unstamped issuers log out cleanly, consent readers mirror the writer version, unknown picker tiers degrade safely, model-list caches and pending-login/consent/config files tighten modes on pre-existing files, and the auth sleep timer is cleared on abort. Project settings cannot hit prototype context limits; the node check points standalone builds at the installer.
- Low-severity tooling and packaging follow-ups: removed slash commands are intercepted instead of sent as prompts, `-p`/`--print` reach the friendly unsupported message, argv is sliced consistently, paste collapse preserves pi's cursor-adjacent path-spacing semantics and cleans text, RTK runs before the tool guard with redirect-safe parsing (including /dev/null and fd duplication) and per-session caches, tool-result filtering covers every text tool including `ls`, web spill files live in the private agent dir with chronological global retention, credential file names are refreshed per result, `fff` truncation/notice copy is accurate, managed tool symlink races are avoided, tool outcomes keep still-present failures across compaction/reload, and the README/help/env contract is aligned. `package.json` is private, runtime assets are staged and swapped atomically, install rollback covers the photon wasm and validates against the staged runtime, and the cache-lock heartbeat stops with its parent.
- Performance: startup of the AOT binary is 14–18 ms; `fffGrep` now skips VCS internals (`.git`/`.hg`/`.svn`/`.jj`) and empty index results in the hidden-file probe, and caches the hidden-file candidate list per finder (5 s TTL) instead of re-walking the whole tree on every grep. Measured on an 8 000-file / 96 MB corpus: common-pattern grep 37 → 21 ms, rare-pattern probe 60 → 19 ms; on this repository the fff path is 8.5 ms vs 11.2 ms for ripgrep. The streaming read tool now caches sparse line checkpoints per file (invalidated on size/mtime/ctime/inode change), so re-reading a far offset in a 150 MB file drops from ~150 ms to ~2 ms.

## Cleanup follow-up (0.6.44)

- Removed the SDK's `/import`, `/share` and `/bug` commands, dispatch branches, implementations, imports and `/bug` crash/report hints.
- Replaced remaining `/buy-credits` and npx/npm install instructions with `freepi.ai/buy` and standalone binary wording.
- Trimmed dead `@freepi/shared` / `@freepi/pi-ads` contracts and stale test references for removed features.
- Restored the local `/usage` command (allowance, credits, premium balance, refill and optional token stats).
- Removed referral/campaign attribution plumbing (`--ref`, `--src`, `attribution.json`, `signup_src`/`referral_code` fields) and unused client `/me` fields.
- Removed unused devDependencies (`@dennisonbertram/agent-drive`, `tweetnacl`), stale `rapports/` audit files and outdated fork metadata.
- Removed dead ads options/paths (`REFRESH_ON_TURN_END`), the stale `.mirror-state.json`, and unused `MeResponseSchema` fields.
- Hardened SDK patch tests with a pre-patch fixture and refreshed fork contributing/copy tests.

## Fork cleanup

### Removed

- Self-update, `/update`, and update-on-launch resume/relaunch flows.
- `/whats-new`.
- Secret Shield (`secret-shield`, `secret-vault`).
- `/feedback` and `/bug` reporting.
- `/import` and `--import` (Claude Code, Codex, OpenCode handoff).
- Old experiments: resume on launch, switch-in, cost experiment.
- Leftover `/redeem` and `/buy-credits` UI.
- Dead `fetchExactLatestVersion` helper and stale test references.
- Theme choice and `light.json`: the CLI always uses `dark.json`, and `/settings` has no Theme row.
- `/undo` checkpoints and `/todos` task list tool/widget.
- Shell sandbox module and its tests (dead code, never activated).
- Loop-guard circuit breaker (40-turn / 3-compaction "Continue?" pause prompts and bypass/stop options).
- Dead remnants of earlier removals: `npm-cli`, obsolete path helpers, unused media/visual helpers, and unused `@freepi/shared` contracts (hive, changelog, plans, video, tweets, send-to-computer).

### Kept

- Sign-in, consent, credentials, provider, model picker, ads, credit allowance and the `/usage` command.
- `ask_user` choice tools.
- Background shell (`/jobs`).
- Startup version check; a version below the server minimum prints a short
  message and exits 1.

### Added

- `install.sh`: one-line install that clones the repo and builds a standalone
  binary with Bun (no npm, no Node at runtime) and preinstalls `rg`/`fd` in
  `~/.free-pi/agent/bin` (system links first; downloads use pinned releases with
  SHA-256 verification). Builds are cached in `~/.cache/free-pi-cli-build` by
  commit/platform/Bun/build mode/patch version; repeat installs reuse the
  cached binary and runtime assets. The default build uses `--aot` for faster
  startup and lower CPU/RAM; `FREEPI_FAST=1` (or `FREEPI_AOT=0`) selects the
  `--minify --splitting` fallback, and AOT failures fall back automatically.
  Installation uses the frozen lockfile with copyfile installs so SDK patches
  never touch Bun's global cache. Cache writes are locked against concurrent
  installs and old entries are pruned after 30 days. pi's `mcp` CLI is bundled
  in a lazy chunk so it also works in non-AOT compiled binaries.
- Security/build: compiled binaries pass `--no-compile-autoload-bunfig` and
  `--no-compile-autoload-dotenv`, and the SDK patch script removes the relative
  `./src/utils/image-resize-worker.ts` worker path so a repository cannot run
  code during `--version` or image resizing. SDK patches moved to
  `scripts/patch-sdk.ts`; startup skips parsing the SDK changelog.
- Single-file binary support: skips the `node_modules` install check and embeds
  skill helper files.
- Performance: streaming assistant updates are throttled (80 ms) and rendered
  with a block-cached markdown path; the full/expanded `write` renderer only
  processes visible lines and defers syntax highlighting until completion.
- Memory/CPU: the pi SDK loads only when the TUI launches (logout, mcp, consent,
  sign-in and update checks stay light), and `zod` is no longer loaded on the
  normal startup path; tool-guard credential checks/redaction avoid repeated
  reads, copies and stringifying; tool-view releases old row closures on session
  shutdown; compaction chunk sizing no longer JSON-stringifies every message;
  background output ring buffers use a deque; embedded skill helpers load lazily;
  tool line counts and diff counts avoid splitting large outputs.
- Transcript memory: the fullscreen chat keeps rendered lines only around the
  viewport (64-row margin) and keeps offscreen rows as cached heights, releasing
  their line caches and re-rendering on scroll. Search, text selection and
  regular TUI mode still render the complete transcript.
- Tool startup/env: `PI_CODING_AGENT_DIR` is pinned to `~/.free-pi/agent` before
  the SDK loads, and existing system `rg`/`fd` are linked into
  `~/.free-pi/agent/bin` at launch. Grep/find calls skip pi's per-call
  `spawnSync("rg --version")` (~6 ms each) and no managed binaries are written
  to `~/.pi/agent`. The compiled installer also skips loading highlight.js's
  ~190 extra grammars in the background (~180 ms CPU / ~10 MB RSS under Bun).
- Fast grep: the default no-context `grep` tool parses plain ripgrep
  `path\0line:text` output instead of `--json` + `JSON.parse` per line (context
  searches still use pi's implementation). Same output/notices, ~2× faster
  on 100-match searches (69 ms → 33 ms locally).
- Gravity startup: the Gravity pixel SDK load is deferred until launch/TUI init
  and awaited only before `/ads/next` (including its session id, with a bounded
  wait); the compiled installer also stubs the SDK's unused `axios` import
  (pixel uses fetch), removing the axios module graph from startup while keeping
  the Gravity SDK pixel and headers intact.
- Tooling/tests: Biome 2.6.11 lint+format (`bun run lint`, `bun run lint:fix`)
  with zero diagnostics; typecheck and lint run through Bun; test theme fixtures
  no longer depend on `PI_PACKAGE_DIR` and `bun test --parallel` passes reliably;
  `npm-shrinkwrap.json` mirrors the new dev dependency.
- Loop latency: the startup/`turn_end` `/me` meter refresh and the launch
  `/ads/next` ad are fired without blocking the TUI, set up, or `turn_end`; meter
  responses render in request order and are dropped after shutdown/session
  changes; the saved-credits and big-turn guards share one `/me` fetch (2 s TTL,
  invalidated on token change, bounded by timeouts). The SDK patch also throttles
  intermediate streaming tool-argument JSON parses to 80 ms / 2% growth (final
  arguments still parse completely).
- TUI rendering: streaming `message_update` events are coalesced to one frame per
  80 ms (flushed in order before any other event, bounded timer) and a throttled
  component flush that lands during a model pause now requests a repaint. The
  transcript cache reuses the offscreen prefix on message/tool updates (tail-only
  dirty), only clears width memoization when cached lines are actually freed,
  checks the thinking label without stripping ANSI from every line, skips the SDK
  mermaid lexer when there is no mermaid block, raises streaming markdown caches
  to 8 000 blocks / 20 000 fence lines, and wraps visible thinking markdown in
  `MouseRegion` with its own block cache. A plain click (selection anchor equal
  to focus) no longer disables the viewport window.
- Session memory/resume: `--continue` and `--session` discovery reads only session
  headers (`findMostRecentSession` + `findById`) instead of decoding every
  session with `list`; `buildSessionProjection` is memoized per leaf/count and
  `_buildBoundaryContext` is built lazily when no drafts exist; the SDK loader
  decodes JSONL lines from bytes instead of whole 1 MB chunks; compacted history
  is released and its message `content`/`details` reload on demand from an open
  transcript descriptor (materialized safely on the mid-session rewrite path).
- Startup/build/runtime: with a stored JWT, `pi-launch` is preloaded while the
  startup version request runs (best-effort and never before `/me`'s version
  gate). Built-in provider catalogs are loaded lazily from JSON data only when a
  provider is configured/stored, while all providers remain registered for
  `/login`; the npm `dist/` bundle now includes the pi SDK and ships its assets
  in `dist/sdk-runtime`, and Node enables its compile cache. The bundled runtime
  also ships `quickjs.wasm`, lazy `providers-data` and a self-contained codemode
  worker loaded from a `data:` URL, fixing codemode/MCP in compiled and bundled
  builds. `CACHE_VERSION` is now 7.
- Tool execution/memory: model-issued bash results drop unused
  `structuredContent` (nested codemode calls keep the full redaction check); the
  tool-result handler removes the duplicated `details.truncation.content` while
  keeping the counters, and reads/stat secret values once per result instead of
  once per chunk. Fast-grep records huge lines (64 KB+) early and skips to the
  newline, and the background output ring buffer clears references to evicted
  chunks. The SDK patch removes the unused `edit` `details.patch`, bounds Myers
  diff work with a prefix/suffix fallback for huge edits, normalizes edit
  content once per call instead of once per replacement, and applies temp-file
  backpressure to bash stdout/stderr while suspending the post-exit stdio grace
  timer so the tail is not lost. `CACHE_VERSION` was bumped for these patches.
- Prompt/tool efficiency: working rules now ask for independent reads/searches/checks to be
  issued as parallel tool calls in the same turn, and `find_skill` guidance puts the lookup in
  the same turn as initial reads. Tool outputs default to a 24 KB cap (SDK default plus
  `web_search`/`docs_lookup`, preserving the sponsored line); grep and bash also benefit from
  RTK (Rust Token Killer, pinned `rtk-oss` v1.4.0): bash commands are rewritten through
  `rtk rewrite` fail-open, with the binary preinstalled/linked in the managed tool bin;
  `RTK_DISABLED=1` or `FREEPI_RTK=0` opt out.
- Context/TUI/session follow-ups: compaction now targets ~250k tokens for large-window models
  (proportional for smaller contexts, via per-model `reserveTokens` overrides) instead of
  compaction near >800k tokens. The working spinner defaults to 240 ms; completed chat rows
  are cached during the running turn while streaming rows still redraw. Session loading
  (M2b) creates lazy stubs for pre-compaction message content/details and hydrates on demand,
  sharing line offsets with the compacted-history release path.
- Local CPU/memory optimizations: well-formed strings skip the surrogate regex in
  `sanitizeSurrogates` (O(1) on one-byte strings); text-only message arrays are no longer
  copied by `replaceImagesWithPlaceholder`; `emitContext` skips its `structuredClone` when the
  only context handler is marked read-only (free-pi's skill handler); edit diffs are windowed
  around the matched offsets with lazy fuzzy normalization and an O(1) duplicate check
  (`edit` on an 8.6 MB file: ~300 ms → ~55 ms); large `read` calls with offset/limit stream in
  1 MB chunks and keep only the requested line window (105 MB read peak RSS ~300 MB → ~90 MB);
  session resumes use a sidecar byte-offset index (`.jsonl.idx`) updated on append/rewrite
  (50 MB / 5 000-entry session: ~270 ms → ~50 ms on resume, ~15 MB RSS delta); and
  `buildSessionProjection` reuses the previous projection incrementally for append-only
  message turns. Session open is now cooperative (`freePiOpenAsync` yields to the TUI every
  128 lines when scanning, while the sidecar path resumes without scanning), compaction
  releases old tool-row closures/pins, and live append offsets + memoized lazy getters avoid
  rescanning and re-reading transcript rows. The default AOT binary is also minified and
  verified with a startup check before replacing an existing install. `CACHE_VERSION` is now 16.
