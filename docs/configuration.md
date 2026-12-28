# Configuration

`free-pi-cli` uses `~/.piz` (`PIZ_DIR` overrides it). The file formats are compatible with pi (`settings.json`, `auth.json`, `models.json`, `AGENTS.md`), but the directory is not shared with `~/.pi`.

## Files

| File | Purpose |
|---|---|
| `~/.piz/settings.json` | defaults: provider, model, thinking level, approval mode, theme |
| `~/.piz/auth.json` | API keys per provider: `{"<provider>": {"type":"api_key","key":"..."}}` |
| `~/.piz/models.json` | custom providers and model lists |
| `~/.piz/AGENTS.md` | global context file (also `AGENTS.override.md`, `AGENTS.MD`, `CLAUDE.md`, `CLAUDE.MD`) |
| `~/.piz/memory.md` | cross-session memory (`/memory`) |
| `~/.piz/sessions/` | session files (see [Sessions](sessions.md)) |
| `~/.piz/history.txt` | input history |
| `~/.piz/catalog-cache.json` | cached FreePi `/client-version` catalogue (1 h) |
| `~/.free-pi/agent/credentials.json` | FreePi JWT (`FREEPI_AGENT_DIR` overrides the directory) |
| `~/.free-pi/agent/consent.json` | accepted FreePi consent version |
| `~/.free-pi/gravity/` | Gravity pixel attribution/session state (mode 0700, files 0600) |

## settings.json

```json
{
  "defaultProvider": "free-pi",
  "defaultModel": "deepseek/deepseek-v4-flash",
  "defaultThinkingLevel": "high",
  "approvalMode": "yolo",
  "theme": "auto",
  "cacheRetention": "short"
}
```

- `approvalMode`: `yolo` (default), `ask`, `read-only`. Launch flags `-x`, `--ask`, `-r` override it and survive `/reload`.
- `theme`: `dark`, `light`, `auto`, or a custom name from `~/.piz/themes/<name>.json`.
- `defaultThinkingLevel`: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`.

## Providers

FreePi is built in and is the default provider:

- Base URL: `https://api.freepi.ai` (`FREEPI_BASE_URL` overrides it).
- Default model: `deepseek/deepseek-v4-flash`; the model list is refreshed from `/client-version` (cached for 1 h, 1.5 s timeout, skipped when another provider is selected).
- Credentials: `FREEPI_TOKEN`, or `~/.free-pi/agent/credentials.json` written by `login free-pi` / the guest flow.
- `models.json` cannot override the `free-pi` base URL or API type.

Other providers are configured in `~/.piz/models.json`:

```json
{
  "providers": {
    "deepseek": {
      "baseUrl": "https://api.deepseek.com",
      "api": "openai-completions",
      "apiKey": "sk-...",
      "models": ["deepseek-v4-flash", "deepseek-v4-pro"]
    }
  }
}
```

`providers` can also be an array of `{ "name", "baseUrl", "api", "apiKey", "models", "contextWindow" }`. `api` is `openai-completions` (default), `openai-responses`, or `anthropic-messages`. Model entries can be strings or objects with `id`, `contextWindow`, `maxTokens`, `vision`, `reasoning`.

Keys can also come from `auth.json` (`piz login <provider> <key>`) or from `<PROVIDER>_API_KEY` (hyphens removed, upper-case; e.g. `DEEPSEEK_API_KEY`).

## FreePi auth, consent and guest session

- First run in a terminal: consent prompt, then a guest session is started and stored in `~/.free-pi/agent/credentials.json`.
- Non-interactive runs need an existing consent receipt; otherwise the CLI prints the consent notice and continues without a FreePi key.
- `free-pi-cli login free-pi` runs the GitHub device flow; `free-pi-cli logout free-pi` revokes and removes the local credentials.
- `/login free-pi <token>` or `/login <provider> <key>` updates the running session immediately.

## Ads and credits

On FreePi, the CLI shows a fixed ad banner above the editor and a credits line in the footer. `GET /me` runs in the background and updates credits, the low-credit/refill card and server notices.

- Ad context (`x-ad-context`) is only sent after the current consent version is accepted; it carries the latest user/assistant pair, redacted for secrets, and is `none` for conversations on your own API key or when the pair is private.
- `FREEPI_NO_GRAVITY_PIXEL=1` (or `true`) disables the Gravity pixel and ad context.
- `CI` set to a non-empty value also disables the Gravity pixel and ad context.
- `NO_COLOR` disables colour in meter output.

## Environment variables

| Variable | Effect |
|---|---|
| `PIZ_DIR` | config directory (default `~/.piz`) |
| `PIZ_PROVIDER`, `PIZ_MODEL` | default provider/model |
| `<PROVIDER>_API_KEY` | provider key |
| `FREEPI_TOKEN` | FreePi JWT |
| `FREEPI_BASE_URL` | FreePi API base URL |
| `FREEPI_AGENT_DIR` | FreePi credentials/consent directory |
| `FREEPI_NO_GRAVITY_PIXEL` | disable Gravity pixel and ad context |
| `NO_COLOR` | plain meter output |
| `CI` | disable Gravity pixel and ad context |
| `AD_MIN_COLUMNS`, `AD_INLINE_TURN_FREQUENCY` | ad layout thresholds |
| `FREEPI_FAST_GREP` | set to `0`/`false` to disable the ripgrep fast path |
| `OPPI_BASH_TIMEOUT` | default bash timeout in seconds (default `300`, max `86400`) |
| `OPPI_MAX_OUTPUT_CHARS` | bash output limit before head/tail truncation (default `12000`) |
| `OPPI_OUTPUT_DIR` | directory for bash output logs and `.full.log` snapshots (default `/tmp/oppi-output`) |
