# Tools

FreePi ports Oppi, Hugging Face's Pi plugin: the four tools, their schemas, argument aliases, result shaping and system prompt.

The model gets four built-in tools, in this order: `bash`, `read`, `edit`, `write`.

| Tool | Behavior |
|---|---|
| `bash` | Run a command in a fresh shell in the working directory. Default timeout 300 s (`OPPI_BASH_TIMEOUT`), max 86400 s. Output goes to a file, not a pipe. On timeout only the foreground command is stopped; background jobs (`&`, `nohup`, `setsid`) keep running. Long output keeps 1/3 head + 2/3 tail and saves the full log. |
| `read` | Read raw text (no line numbers), up to 2000 lines or 50 KB per call, with `offset`/`limit` continuation notices. Images (jpg, png, gif, webp, bmp) are attached with a note naming the file. |
| `edit` | Replace exact `oldText` with `newText` in one file; `edits[]` are matched against the original file, must be unique and non-overlapping. The result shows the changed lines as a diff. |
| `write` | Create or overwrite a file, creating parent directories. The result reports lines and bytes written. |

## `bash`

- Parameters: `command` (required), `timeout` (optional seconds).
- Aliases: `cmd` / `script` → `command`; `timeout_seconds` / `timeoutSeconds` / `timeout_sec` → `timeout`. A numeric string timeout such as `"5"` is accepted.
- Runs `bash -c <command>` in a fresh shell in the working directory; `cd` does not carry over between calls. The full process environment is inherited, as in Oppi/Pi.
- stdout and stderr are combined and written to `run-<pid>-<counter>.log` under `OPPI_OUTPUT_DIR` (default `/tmp/oppi-output`).
- Timeout: SIGINT goes to the process group; background jobs ignore it. After a 2 s grace period, only non-background foreground members and the shell are SIGKILLed. Background jobs survive. Aborting the turn kills the whole group.
- Output shaping: each line keeps only the text after its last `\r` (progress bars collapse). Output over `OPPI_MAX_OUTPUT_CHARS` (default 12000) keeps 1/3 head and 2/3 tail on line boundaries, with a marker giving the omitted char/line counts, the saved `.full.log` path, and `grep -n` / `sed -n` hints.
- Result notes: `[exit code N]`, `[killed by SIG...]`, `[timed out after ...]`, `[took ...]` (commands taking at least 30 s), and `(no output)` when the body is empty. A successful command has no `[exit code 0]` note.
- Missing required arguments fail with an error listing every parameter the tool takes; unknown arguments are named.

## `read`

- Parameters: `path` (required), `offset` (1-based first line), `limit` (number of lines).
- Aliases: `file_path` / `filePath` / `filename` / `file` / `absolute_path` → `path`; `start_line` / `line` → `offset`; `lines` / `max_lines` → `limit`.
- Text is returned raw, without line-number prefixes. Pi's limits apply: 2000 lines or 50 KB per call, whichever is hit first. Continuation notices say `[Showing lines A-B of N. Use offset=K to continue.]` or `[N more lines in file. Use offset=K to continue.]`. A first line over 50 KB returns the `sed -n 'LINEp' PATH | head -c 51200` fallback.
- Images are detected by magic bytes (JPEG, PNG, GIF, WEBP, BMP) and attached to the request. The text note is `Image <path> [mime]`. For models without vision, the result adds `[Current model does not support images. The image will be omitted from this request.]` and the image is not sent.

## `edit`

- Parameters: `path` (required), `edits` (required array of `{oldText, newText}`).
- Aliases: path aliases as in `read`; `old_string` / `old_str` / `old` → `oldText`; `new_string` / `new_str` / `new` → `newText`, both at top level and inside `edits[]`. A single edit object, a JSON-encoded edits string, and legacy top-level `oldText`/`newText` are accepted.
- Matching follows Pi: exact match first, then fuzzy matching (NFKC normalization, smart quotes, dashes, special spaces, trailing whitespace). BOM and CRLF line endings are preserved. Each edit must match exactly once in the original file and edits must not overlap.
- Result: `Edited <path> (N replacement(s)). Changed lines (- old, + new):` followed by Pi's line-numbered diff (4 context lines). Diffs over 3000 chars are cut with `[... diff cut; read the file to see the rest]`.

## `write`

- Parameters: `path` (required), `content` (required).
- Aliases: path aliases as in `read`; `contents` / `text` / `data` → `content`.
- Creates parent directories and overwrites an existing file. Result: `Wrote <path> (N line(s), B bytes).`

## Paths and permissions

- `read`, `edit` and `write` resolve relative paths against the working directory and accept absolute paths as given, like Oppi/Pi. There is no workspace confinement.
- `write` and `edit` follow symlinks to their target and preserve existing file permissions.
- `bash` runs with the working directory as its cwd and inherits the full process environment, like Oppi/Pi.
- Approval modes: `yolo` (default, no questions), `ask` (confirm tools that mutate state, run shell commands or delegate), `read-only` (mutating and shell tools are refused). In print mode, `ask` refuses those tools.

## System prompt and context files

- The default system prompt is Oppi's exact prompt: `You are oppi...`, the four-tool list, the bash timeout/output rules, the background-job hint, and the task-facts instruction.
- Context files are loaded Pi-style: the first of `AGENTS.override.md`, `AGENTS.md`, `AGENTS.MD`, `CLAUDE.md`, `CLAUDE.MD` in `~/.piz` (or `PIZ_DIR`), then the same candidates from the filesystem root down to the working directory. Each is appended as `Instructions from <path>:\n<content>`.
- The Oppi prompt is always used. Automatic `SYSTEM.md` / `APPEND_SYSTEM.md` injection is not used.

## Output limits and compression

- `bash` and `read` use Oppi/Pi's own limits described above. FreePi's extra ingress shaping and context-usage footer are skipped for the four Oppi tools, so their results match Oppi/Pi.
- `/compact` asks the model to summarize old turns into a single concise summary.

## Environment

| Variable | Default | Effect |
|---|---|---|
| `OPPI_BASH_TIMEOUT` | `300` | Default bash timeout in seconds (also shown in the prompt and tool description) |
| `OPPI_MAX_OUTPUT_CHARS` | `12000` | Bash output limit before head/tail truncation |
| `OPPI_OUTPUT_DIR` | `/tmp/oppi-output` | Directory for bash output logs and `.full.log` snapshots |
