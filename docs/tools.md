# Tools

The model gets nine built-in tools. Every tool runs inside the workspace root (the directory passed to `free-pi-cli` or the current directory); paths that escape via `..` or an outside absolute path are rejected.

| Tool | Purpose |
|---|---|
| `read` | Read a file with 1-based line numbers. `offset`/`limit` for a slice, `tail` for the last N lines, `around` for a window centered on a line. Images are decoded for vision models. |
| `write` | Write a file, creating parent directories. `createOnly` refuses to overwrite; `dryRun` previews. `content` is required. |
| `edit` | Replace exact `oldText` with `newText`; each edit must match exactly once unless `replaceAll`. `dryRun` validates without writing. |
| `multi_edit` | Apply edits to several files atomically: all edits are validated first, nothing is written if any fails. Entries for the same resolved path are merged. |
| `bash` | Run a shell command with a timeout (default 30 s), optional `cwd` inside the workspace, and `background` for servers or long builds. |
| `grep` | Search file contents by regex or literal text. Supports `glob`, `ignoreCase`, `literal`, `context`, `limit`, `filesWithMatches`, `invert`, `count`, `maxDepth`, `maxBytes`, `exclude`. Uses ripgrep when available, otherwise a native matcher. |
| `find` | Find files or directories by glob, with `type`, `sort=mtime`, `ignoreCase`, `maxDepth`, `exclude`, `limit`. |
| `ls` | List a directory: directories first, files with byte sizes. `all` includes hidden/ignored entries; `sort=mtime`, `type`, `exclude`. |
| `skill` | List installed skills or load one by name (`SKILL.md`). |

## Workspace confinement and permissions

- `write`, `edit`, `multi_edit` resolve symlinks to their target, preserve existing file permissions, and refuse paths outside the workspace root.
- `bash` runs with the workspace as its root; commands that modify source files are discouraged in favour of `write`/`edit`.
- Approval modes: `yolo` (default, no questions), `ask` (confirm tools that mutate state, run shell commands or delegate), `read-only` (mutating and shell tools are refused). In print mode, `ask` refuses those tools.
- Environment variables matching secret patterns (`*_API_KEY`, `*_TOKEN`, `*_SECRET`, `*PASSWORD*`, `DATABASE_URL`, `AWS_ACCESS_KEY_ID`, …) are filtered out of `bash` commands.

## Output limits and compression

- `read` output is capped at 24 KiB; `grep`/`find`/`ls` default to 200 results.
- Large tool results are shaped on ingress: above 3,000 estimated tokens (12,000 for `read`) they are replaced by a head/tail excerpt, and on vision models by a dense image frame plus excerpt when that saves tokens. The shaped result is final and never rewritten, keeping the prompt cache prefix stable.
- `/compact` folds old turns into short cards without calling the model.
