# AGENTS.md

## This repo is a fork

`free-pi-cli-minimal` is a fork of `dennisonbertram/free-pi-cli` (the public
mirror of `packages/cli` from the private `dennisonbertram/free-pi` monorepo).
This fork is the main working repo: edit `src/`, `test/`, docs and config
here, commit on `main`, and push to `fork` (or `origin` when set to this repo).

Rules for agents:

- Edit source files here freely. Do not copy changes back into the upstream
  mirror repo; upstream syncs are merged by rebasing this fork on
  `origin/main` when needed.
- `dist/` is gitignored. Build it locally with `bun run build` (or
  `npm run build` if bun is installed) before installing the binary.
- Keep private repo names, secrets, and server-side spend or tier values out
  of this repo.
- Do not publish to npm from this repo.

## Local install (this machine)

- Built package is installed globally under Node 24:
  `~/.nvm/versions/node/v24.24.0/lib/node_modules/free-pi-cli`
  (built from `dist/` via `npm pack` + `npm install -g`).
- `cs` uses this binary through the `freepi` harness (`command = "free-pi-cli"`).
