# Sessions

Sessions are JSONL files under `~/.piz/sessions/<cwd-slug>/<timestamp>.jsonl`, one message per line, appended as the conversation grows. Sessions in the same directory are listed newest first (one `stat` per file, sorted by mtime, ties keep discovery order).

## Format

- First line: session metadata `{"cwd":"...","started":<unix seconds>,"title":"..."}`.
- Following lines: one message per line, with `role`, `content`, optional `reasoning`, `thinking_signature`, `tool_calls`, `tool_call_id`, `image`/`image_mime`/`image_w`/`image_h`/`image_file`, and `provider`.
- `provider` records which provider produced the message. Messages from any provider other than `free-pi` (or with no provider) are treated as private: they are never sent as ad context, and a conversation ending on a private pair sends `x-ad-context: none`.
- Images are stored as files under `~/.piz/sessions/<cwd-slug>/images/` and referenced by `image_file`.

A lightweight mirror `<session>.meta.json` stores the title, preview and turn count for fast listing without reading the full transcript. It is rewritten whenever the title changes or the session is compacted.

## Operations

- `-c` continues the latest non-empty session in the current directory; `-s <id|index>` resumes a specific one; `/sessions` and `/resume` switch interactively.
- `/new` and `/clear` start a fresh session; `/fork <n>` copies the conversation up to message `n` into a new session.
- `/undo` removes the last turn from the end of the file (works on sessions larger than 8 MB).
- Every message is saved as soon as it is appended, including after provider errors and partial replies aborted with Esc.
- After `/compact`, the session file is rewritten to match the compacted in-memory history.
- `/title <text>` updates the title in the mirror (and in the metadata line if it has not been written yet).
- `/export` writes an HTML transcript; `/dump` copies the transcript to the clipboard.

## Compaction

`/compact` (and the automatic hard threshold) asks the model to summarize old turns into a single concise summary, keeping the most recent turns. Non-Oppi tool results are shaped on ingress: large results are replaced by a head/tail excerpt. Oppi `bash` and `read` results keep their own truncation markers and full-output hints. Shaped results are final and never rewritten, so the prompt cache prefix stays stable.
