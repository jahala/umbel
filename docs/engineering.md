# Engineering

How we write, test and ship umbel. A rule here names what holds it. One that
nothing holds says so.

## Code

| Rule | Held by |
|---|---|
| Imports point down: faces, operations, adapters, core | `test/unit/repo/layers.test.ts`, and `weeder.toml` on commit |
| Core and operations start no process, open no file and no socket | `test/unit/repo/layers.test.ts` |
| Every tmux call goes through `adapters/tmux.ts`, with a time limit | `test/unit/repo/no-bare-tmux.test.ts` |
| Strict types, no `any`, no unused names | `bun run typecheck`, `bun run lint` |
| The shell scripts hold up under shellcheck | `bun run lint:shell` |
| A verb's fields are written once, for the CLI and MCP | `test/unit/verbs.test.ts`, `test/unit/verb-help.test.ts` |
| Documented examples, flags, exit codes and variables exist | `test/unit/repo/reference.test.ts`, `test/unit/verb-help.test.ts` |
| A document points only at files that exist | `test/unit/repo/docs-paths.test.ts` |
| A worker's options are written once and reach a host | `test/unit/hosts.test.ts` |
| Wait reasons and exit codes match the contract with plotplot | `test/unit/repo/runner-contract.test.ts` |
| `garden.json` states the real version, that release's archives, the tool count and the start-up cost | `test/integration/garden.test.ts` |
| A secret never reaches a command line | `test/integration/spawn.env.test.ts` |

Three more are for the reviewer, because no tool can judge them:

- **A function computes or acts.** What it needs is a parameter.
- **A failure has a class** in `core/errors.ts` when a caller can act on it. Faces
  turn it into an exit code. Nothing below a face prints.
- **A comment says why**, with the issue or the CLI version that taught us.

JSON written by another program is read through `core/json.ts`, where a value of the
wrong shape reads as absent. Input from a caller is parsed with zod and refused.

## Tests

Write the failing test first. If you cannot make it fail, the problem is not
understood yet.

| Kind | Command | What it is | Time in CI |
|---|---|---|---|
| Unit | `bun run test:unit` | pure functions, and operations with stand-in adapters | half a minute |
| Integration | `bun run test:integration` | real tmux, real files, a fake CLI | 5 to 6 minutes |
| End to end | `bun run test:e2e` | the command line and the MCP server as a caller runs them | 4 to 5 minutes |
| Smoke | `UMBEL_SMOKE=1 bun run test:smoke` | the real CLIs, on a real subscription | by hand |

- While you work, run the files you touch: `bun test --timeout 60000 FILE`.
- Before a pull request, run `bun run check`. CI runs the same three suites side by
  side.
- Use the package scripts, or pass `--timeout 60000` yourself. bun applies a timeout
  set in a preload or in `bunfig.toml` to the first file only.
- A test file is named after what it tests, a verb or a module of `src/`, with an
  aspect after a dot when the subject has more than one file: `wait.idle.test.ts`. A
  new test goes into the file of its subject. Give an aspect a file of its own when the
  subject's file takes more than a minute. `test/unit/repo/` holds the checks of the
  repository itself. Nothing checks these names but the reviewer.
- Set-up lives in `test/support/`. `bench.ts` gives a test its folders and ends its
  workers, `fakes.ts` starts one on a fake CLI, `cli.ts` runs umbel, `until.ts` waits for
  an event. Add to one of these before you write a helper in a test file.
- The fakes in `test/fixtures/fake-*.sh` print the ready line, fire the hooks and
  write the transcript format of the CLI they stand for. Transcript readers are
  tested on trimmed recordings of the real CLIs.
- Every run has its own tmux server, state root, temp folder and home folder, and
  clears them as it ends. `test/setup.ts` also clears after runs that were killed, and
  `test/integration/test-run.test.ts` fails when a run leaves something, in the real
  home folder too. CI fails when a whole suite does. The smoke suite keeps the real
  home, where the CLIs are signed in.
- Never join a path to `homedir()` in a test. Bun reads it once, before the run has a
  home folder of its own.
- Wait for the event, with a limit. Never sleep for a guessed time. The limit is there
  for a hang: a test never fails because the machine was slow.

Run the smoke suite after a change to hooks, launch arguments, typing or transcript
reading, and when a CLI's version moves. CI never runs it: most of it spends a real
subscription. A test that only asks what a CLI sends can give it a model of its own, a
server in the test, as `test/smoke/claude/clean.smoke.ts` does.

## Review and merge

- One pull request per change. The commit body says why.
- `master` is always releasable. GitHub refuses a merge until `static`, the three
  `test` jobs and `review` pass, and refuses to delete or rewrite the branch: the
  "Protect master" ruleset. A job that is renamed must be renamed there too, or no pull
  request can merge.
- A change that makes a document false fixes it in the same pull request.
- `.githooks/` holds the weeder guard. It refuses a commit that removes tests unless
  the message says why with a `Weeder-allow:` line. It must be switched on once per
  clone, with `git config core.hooksPath .githooks`.
- There are no users to protect yet, so replacing something deletes the old version
  in the same change.

## GitHub Actions

GitHub's [terms for Actions](https://docs.github.com/en/site-policy/github-terms/github-terms-for-additional-products-and-features#actions)
allow its machines to build, test, deploy and publish this repository, and nothing
unrelated to that. A load out of proportion to its benefit can cost the account its
access.

- A workflow runs because something changed in this repository, never on a timer.
- Every job has a time limit of 20 minutes or less. A full CI run uses about 11
  machine minutes.
- CI never starts a real agent CLI and never calls a model.

`test/unit/repo/workflows-fair-use.test.ts` holds the first two. A reviewer holds the third.

## Dependencies

Three at run time: the MCP SDK, `zod` and `yaml`. Bun's version is pinned by
`packageManager` in `package.json`, and CI reads it from there. Dependabot proposes updates weekly, and
`dependency-review` refuses a new one with a known moderate flaw. A new dependency
needs a reason in the commit.

## Release

1. A pull request sets the version in `package.json` and `garden.json`, there in the
   download addresses too.
2. Once it is merged and `master` is green, push a tag `vX.Y.Z` on it. `release.yml`
   builds the four binaries, starts each on a machine of its own kind, and publishes
   them only if all four start.
3. `gh release download vX.Y.Z -p SHA256SUMS -O - | bun run scripts/formula.ts` prints
   the formula. Commit it as `Formula/umbel.rb` in jahala/homebrew-tap, then try
   `brew install jahala/tap/umbel`.

## Where each agreement lives

| Agreement | Home |
|---|---|
| Why umbel exists, and what belongs in it | [positioning.md](positioning.md) |
| How it is built | [architecture.md](architecture.md) |
| What each CLI does | [providers.md](providers.md) |
| Every flag, tool, exit code and variable | [cli-reference.md](cli-reference.md) |
| The workflow file | [workflows.md](workflows.md) |
| What was decided, and why | [decisions.md](decisions.md) |
| What is left | [roadmap.md](roadmap.md) |
| Planned work and its proof | `docs/tend/`, read with `tend next docs/tend` |
| Past audits | `docs/reviews/` |
