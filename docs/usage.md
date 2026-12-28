# Usage

`free-pi-cli` has two modes: interactive (default) and print (`-p`, one-shot answer).

## Interactive mode

```sh
free-pi-cli [directory] [options]
```

The editor sits at the bottom with a fixed ad banner above it on FreePi. While a turn is running, Enter queues the message for the next turn; Esc aborts the current turn.

Input helpers:

- `@./path` embeds a file in the prompt (Tab completes paths).
- `!cmd` runs a shell command and sends `!cmd` plus its output to the model; `!!cmd` runs it without sending.
- Pasting an image attaches it to the next message when the model supports vision.
- `/` opens the slash-command picker; `?` on an empty editor opens the shortcut overlay.

Keys:

| Key | Action |
|---|---|
| Enter | send (or queue while a turn is running) |
| Alt+Enter | insert a newline |
| Esc | abort the running turn; on an empty editor, edit the last input |
| Ctrl+C | abort; twice on an empty editor quits |
| Ctrl+B | move running activities to the background |
| Ctrl+T | toggle thinking blocks |
| Ctrl+O | toggle tool output |
| Ctrl+L | clear the screen |
| Ctrl+R | search the transcript |
| Ctrl+U / Ctrl+K / Ctrl+W | clear line / kill to end / delete word |
| Ctrl+V | paste clipboard |
| Up / Down | history (or scroll when the transcript is scrolled) |
| PgUp / PgDn | scroll the transcript |
| Alt+W | workflow details |

## Print mode

```sh
free-pi-cli -p "prompt"
echo "prompt" | free-pi-cli -p
free-pi-cli -p -i prompt.txt
free-pi-cli -p -a "long task"     # background run, prints session id and log path
free-pi-cli -p -o jsonl "prompt"  # text | json | jsonl
```

`--ask` and `-r` are honoured in print mode: `--ask` refuses tools that need confirmation instead of prompting.

## CLI options

| Option | Meaning |
|---|---|
| `-p`, `--print` | print mode, stream the answer to stdout |
| `-m`, `--model M` | model id |
| `--provider P` | provider name |
| `-n`, `--new` | new session (default) |
| `-c`, `--continue` | continue the latest session in this directory |
| `-t`, `--title T` | title for a new session |
| `-r`, `--read-only` | read-only: mutating and shell tools are refused |
| `-x`, `--execute` | full access (default) |
| `--ask` | ask before tools that need confirmation |
| `-i`, `--input FILE` | read the prompt from a file (print mode) |
| `-s`, `--session ID` | resume a session by id or list index |
| `-a`, `--async` | print mode in the background |
| `-o`, `--output FMT` | print output format: `text`, `json`, `jsonl` |
| `--system TEXT` | replace the default system prompt |
| `--models` | list available models |
| `--` | everything after is literal (for prompts starting with `-`) |
| `-v`, `--version` | version |
| `-h`, `--help` | help |

Subcommands (first argument only): `login`, `logout`, `reload`, `branch`, `log`, `diff`, `doctor`, `usage`, `sessions`, `memory`.

## Slash commands

| Command | Action |
|---|---|
| `/help` | list commands |
| `/login [provider] [key]` | provider picker with masked key input, or direct login |
| `/logout [provider] \| --all` | clear stored credentials |
| `/status` | session card |
| `/doctor` | environment health check |
| `/diff` | git status + diffstat |
| `/log [n]` | git log --oneline (default 20) |
| `/branch` | current and recent git branches |
| `/reload` | reload settings.json (keeps launch approval flags) |
| `/usage` | token ledger |
| `/jobs [kill <pid>]` | running and background jobs |
| `/workflow` | workflow status and output |
| `/find [text]` | search the transcript |
| `/paste` | attach a clipboard image |
| `/refresh` | fetch `/models` from providers |
| `/think [level]` | thinking level (picker if empty) |
| `/theme [name]` | theme: dark, light, auto, or a custom name |
| `/permissions [mode]` | approval mode: yolo, ask, read-only |
| `/model [spec]` | switch model (picker if empty) |
| `/new`, `/clear` | start a new session |
| `/sessions` | list sessions in this directory |
| `/resume [n]` | switch session (picker if empty) |
| `/title <text>` | set the session title |
| `/tree` | list messages |
| `/fork <n>` | fork a new session from message n |
| `/copy` | copy the last reply |
| `/undo` | remove the last turn |
| `/redo` | resend the last input |
| `/memory [set <text> \| clear]` | cross-session memory |
| `/compact` | snapcompact the context without an LLM call |
| `/fast-compress` | fast-compress status |
| `/plan <goal>` | write PLAN.md then run |
| `/queue` | clear the queued messages |
| `/export` | export the session as HTML |
| `/dump` | copy the transcript |
| `/quit` | quit |

Session-changing commands (`/new`, `/clear`, `/resume`, `/fork`, `/model`, `/plan`) are refused while a turn is running.

## Providers and models

FreePi is the default provider. `/model deepseek/deepseek-v4-flash` stays on FreePi because that id is in FreePi's catalogue; use `deepseek/deepseek-v4-pro` (or another provider prefix) to switch to a different provider. Switching models keeps the conversation, the session id and the ad context state.

See [Configuration](configuration.md) for credentials and environment variables.
