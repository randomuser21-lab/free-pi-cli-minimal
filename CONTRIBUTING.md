# Contributing

Thanks for looking at this. `free-pi-cli-minimal` is the standalone fork of
`free-pi-cli`: the provider, sign-in, ads and daily allowance are kept, while
non-essential upstream features were removed.

## Layout

```
src/            the CLI
src/vendor/     local copies of the shared API contract and the ads extension
test/           tests
scripts/        build, runtime-asset and SDK patch scripts
```

`src/vendor/shared` and `src/vendor/pi-ads` are maintained in this fork. They
are resolved through the `@freepi/*` aliases in `tsconfig.json`. Edit them here
when a fix belongs in the client contract or the ads extension.

The standalone fork does not mirror back to the private monorepo: changes made
here stay here.

## Working on it

```bash
bun install
bun run lint
bun run test
bun run typecheck
bun run build
```

Biome handles linting and formatting (`bun run lint`, `bun run lint:fix`).
CI runs lint, tests, typecheck and build on ubuntu and macos. If you touch process
spawning, path handling, or TTY detection, make sure both legs stay green.

## What gets a quick yes

- A bug fix with a test that fails without it.
- A platform fix for macOS or Linux.
- Tests for something currently untested.

## What needs a conversation first

- New dependencies. The tree is deliberately tiny.
- Anything touching the consent flow, credential storage, or the ad boundary.
  Consent covers ads *and* training on sessions; it must never become something
  a pipe or a flag can satisfy on the user's behalf.
