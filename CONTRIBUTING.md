# Contributing to umbel

## Setup

```sh
bun install
brew install tmux shellcheck   # macOS; on Linux: sudo apt-get install -y tmux jq shellcheck
git config core.hooksPath .githooks
bun run check       # types, lint and every test
```

The hooks need [weeder](https://github.com/jahala/weeder) on your PATH.

## How the code is organised

Start with [docs/architecture.md](docs/architecture.md). To add or change a CLI, read [docs/providers.md](docs/providers.md). The rules, the test commands and what enforces each rule are in [docs/engineering.md](docs/engineering.md).

## Test first

Every fix and every feature starts with a failing test. If you cannot write one that fails, the problem is not understood well enough yet. End-to-end tests drive umbel's command line against fake CLIs in `test/fixtures/`, so they cost nothing. **Never call a real CLI in CI.**

## Smoke tests, against the real CLIs

```sh
UMBEL_SMOKE=1 bun run test:smoke           # all of them
UMBEL_SMOKE=1 bun run test:smoke:codex     # one CLI: claude, codex, gemini, opencode or agy
```

They need the CLI installed and signed in, and they use your subscription. A CLI that is not installed is skipped. Run them after a change to hooks, launch arguments, typing or transcript reading, when a CLI's version moves, and before a release.

## Before a pull request

`bun run lint:fix` settles the formatting, and `bun run check` runs what CI runs. CI must pass before a merge.
