# Changelog — fork minimal

Changes specific to `randomuser21-lab/free-pi-cli-minimal`, on top of upstream
`free-pi-cli` 0.6.42.

## Fork cleanup

### Removed

- Self-update, `/update`, and update-on-launch resume/relaunch flows.
- `/whats-new`.
- Secret Shield (`secret-shield`, `secret-vault`).
- `/feedback` and `/bug` reporting.
- `/import` and `--import` (Claude Code, Codex, OpenCode handoff).
- Old experiments: resume on launch, switch-in, cost experiment.
- Leftover `/redeem`, `/usage`, `/buy-credits` UI.
- Dead `fetchExactLatestVersion` helper and stale test references.
- Theme choice and `light.json`: the CLI always uses `dark.json`, and `/settings` has no Theme row.
- `/undo` checkpoints and `/todos` task list tool/widget.

### Kept

- Sign-in, consent, credentials, provider, model picker, ads and credit allowance.
- `ask_user` choice tools.
- Loop guard (stops runaway tool loops).
- Background shell (`/jobs`).
- Startup version check; a version below the server minimum prints a short
  message and exits 1.

### Added

- `install.sh`: one-line install that clones the repo and builds a standalone
  binary with Bun (no npm, no Node at runtime).
- Single-file binary support: skips the `node_modules` install check and embeds
  skill helper files.
