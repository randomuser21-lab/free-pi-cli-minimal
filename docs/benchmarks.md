# Benchmarks

Measured on a shared 4-core x86_64 Linux machine with Zig 0.16 ReleaseFast, against a local mock server (no TLS). Orders of magnitude are reliable; small differences are not.

| Measurement | Result |
|---|---|
| `--version` | 0.9 ms, 1.2 MB RSS |
| First frame, immediate local server | 19 ms |
| First frame, `/client-version` delayed 8 s | 1.5 s (timeout), then cached for 1 h |
| First frame, 2 000 stored sessions | ~0.1 s (one `stat` per file, O(n log n) sort) |
| Idle interface | 0.07 % CPU, 3.2 MB RSS |
| Memory after 40 messages | bounded by per-event and per-tool arenas |
| Binary (ReleaseFast, stripped) | ~2.7 MB |

Notes:

- `/client-version` is only fetched when FreePi is the selected provider, with a 1.5 s timeout and a 1 h cache in `~/.piz/catalog-cache.json`.
- `GET /me`, `/ads/next`, ad impressions and `git status` run on background threads, so a slow server or large repository does not freeze the interface.
- SSE parsing uses a per-event arena and scans only the tail of the accumulated text for leaked tool-call markers.
- Not measured here: LTO, real TLS latency, real `ripgrep`, slow SSH sessions.
