# umbel: brief for agents

umbel runs one unit of agent work and hands back a result the caller can branch on.
It drives the interactive `claude`, `codex`, `gemini` and `opencode` CLIs, and `agy`,
inside tmux: verbs on the CLI and over MCP, `umbel -p`, and `umbel run FILE`.
TypeScript on Bun, built to one binary. Remote: `jahala/umbel`, main branch `master`.

## Read first

- [docs/architecture.md](docs/architecture.md): how it is built and why each
  mechanism exists. Read it before you change `src/`.
- [docs/providers.md](docs/providers.md): what each CLI does. Read a CLI's section
  before you touch its provider or a screen pattern.
- [docs/engineering.md](docs/engineering.md): rules, tests, and the map of every
  other document.
- [docs/decisions.md](docs/decisions.md): settled questions. Do not reopen one
  without new evidence.

## What belongs here

Invest in the worker, not in orchestration. A new capability is something one worker
can do, on the CLI and over MCP. Retries, fan-out, budgets and merge policy belong to
the caller. Keep the YAML face thin. Full filter:
[docs/positioning.md](docs/positioning.md).

## Hard rules

1. **Test first.** A fix or a feature starts with a failing test. End-to-end tests use
   the fakes in `test/fixtures/`, never a mock and never a real subscription.
2. **No daemon.** tmux keeps workers alive, the filesystem keeps the state, and every
   umbel process is short-lived.
3. **Never a bare `tmux` call.** Go through `runTmux` in `adapters/tmux.ts`. The
   default socket belongs to the user, and a stray command there has ended other
   agents' workers.
4. **A worker's environment never goes on a command line**, and the inherited list
   never gets a whole vendor prefix or a name that can hold a secret.
5. **Answers come from the transcript the worker's own hook named.** Never from the
   screen, and never from a file found by its age or folder.
6. **`turnEnded` answers true for a shape it cannot judge.** Anything else makes every
   read wait out its window.
7. **Bound everything.** No unlimited wait between a deadline and its answer.
8. **Imports point down:** faces, operations, adapters, core. Core and operations do
   no I/O of their own.
9. **Typed errors below, exit codes at the face.** stdout carries the answer, so
   everything else goes to stderr.
10. **One zod schema per verb**, in `faces/verbs.ts`. Refuse what cannot be done as
    asked.
11. **Replace, do not add beside.** Nobody depends on an older version yet: no shims,
    no fallbacks, no TODOs.
12. **Never start a worker with `--bare`.** It skips the hooks, and nothing would end a
    wait.
13. **Stop when behaviour contradicts the design.** Correct
    [docs/architecture.md](docs/architecture.md) before you work around it.
14. **Never `git reset`, and delete with `trash`.**

## Working here

```sh
bun install && git config core.hooksPath .githooks
bun test --timeout 60000 test/unit/wait.test.ts   # one file while you work
bun run check                                     # types, lint and every test
bun run install:bin                               # put this build on your PATH
```

- Tests start real tmux servers on a private socket and end them. If a run leaves
  one behind, that is a bug.
- Before and after a change to hooks, launch flags, typing or transcript reading, try
  the real CLI. The fakes only know what we taught them.
- For a real opencode, give the probe its own `XDG_DATA_HOME`.
- Google refuses this account, so run the real gemini against a local scripted model
  (docs/providers.md) and never claim more than that shows.

## Planning

Planned work lives in `docs/tend/`. Run `tend next docs/tend` for what is next. Only
`tend verify` writes a pass; for this repository it needs
`--runner "bun test --timeout 60000 ./{evidence}"`. A change to a feature's behaviour
updates its page in the same pull request.
