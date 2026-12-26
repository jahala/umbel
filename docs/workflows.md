# umbel workflow guide

A workflow is a YAML file: a set of workers, and one prompt for each of them, with the order they depend on. `umbel run FILE` runs it. Each worker can use a different provider.

The schema is `WorkflowSpecSchema` in `src/core/workflow.ts`, with wait conditions in `src/core/wait.ts`. A key the schema does not know is refused, so a typo cannot be silently ignored. Every example on this page is parsed by `test/unit/repo/reference.test.ts`.

## Quickstart

```yaml
workers:
  assistant:
    cwd: .

steps:
  - run: assistant
    prompt: List the five largest files in this directory.
    outputs:
      result: assistant_last_message
```

```bash
umbel run example.yaml
```

Relative paths in the file (`cwd`, `file:` outputs and `{file: ...}` waits) are read from the directory the workflow file is in, so it runs the same from anywhere.

## Workers

```yaml
workers:
  reviewer:
    cwd: ./worktrees/review      # must exist before umbel run
    provider: claude
    model: sonnet
    allowedTools: "Read,Bash"
    unattended: true
    env:
      HTTPS_PROXY: http://proxy:8080
      ANTHROPIC_AUTH_TOKEN: { fromEnv: DEEPSEEK_API_KEY }

steps:
  - run: reviewer
    prompt: Review the code in this directory.
```

A worker's name has the form `^[a-z0-9][a-z0-9-]{0,62}$`.

| Field | Required | Description |
|-------|----------|-------------|
| `cwd` | yes | The directory the worker runs in. umbel does not make worktrees; run `git worktree add` first. |
| `provider` | no | `claude` (the default), `codex`, `gemini`, `opencode` or `agy`. |
| `model` | no | As for `umbel spawn --model`. |
| `allowedTools` | no | As for `umbel spawn --allowed-tools`. |
| `permissionMode` | no | As for `umbel spawn --permission-mode`. |
| `unattended` | no | As for `umbel spawn --unattended`: the provider asks nobody for permission. Without it a step fails at its first permission prompt, so most workflows want this. |
| `readOnly` | no | As for `umbel spawn --read-only`: the system refuses the worker's writes, except in `$UMBEL_SCRATCH`. |
| `clean` | no | As for `umbel spawn --clean`: the worker starts without your own instructions, memory and tools. Claude only. |
| `env` | no | Variables for this worker, as for `umbel spawn --env`. A value is a literal, or `{fromEnv: NAME}` for umbel's own `$NAME`; use the second form for a secret. |
| `host` | no | The host the worker runs on, added with `umbel host add`. `cwd` is then a path on that host, and outputs can only be `assistant_last_message`. |

## Steps

| Field | Required | Description |
|-------|----------|-------------|
| `run` | yes | The worker that does the step. A worker takes one step. |
| `prompt` | yes | The prompt. It can hold [references](#references). |
| `needs` | no | The workers whose steps must finish first. |
| `wait` | no | When the step is done. By default, when the turn ends, with a limit of 30 minutes. |
| `outputs` | no | What to keep from the step, by name. |

Steps whose needs are met run at the same time. A step that needs itself, directly or through others, is refused before any worker starts.

Each step starts a fresh worker, sends its prompt, waits, reads the outputs and stops the worker. The first step to fail stops the others and ends the run with its own exit code: 124 when the wait timed out, for example ([exit codes](cli-reference.md#exit-codes)). A failed step's record stays under `sessions/`, so `umbel logs` and `umbel read` can say why; `umbel prune` clears it.

## Wait conditions

| Condition | Holds when |
|-----------|------------|
| `stop` | the worker's turn has ended |
| `{file: PATH}` | the file exists |
| `{pattern: REGEX}` | the worker's pane shows a match |
| `{timeout: 10m}` | that long has passed (`90s`, `10m`, `2h`) |
| `{any: [...]}` | one of the conditions holds |
| `{all: [...]}` | every one of the conditions holds |

A wait with no `timeout` of its own is limited to 30 minutes. A step that ends on its timeout has failed.

```yaml
workers:
  fixer: { cwd: ./worktrees/fix, provider: codex, unattended: true }

steps:
  - run: fixer
    prompt: Fix the failing tests, then touch tests-passed.
    wait:
      any:
        - all: [stop, { file: ./worktrees/fix/tests-passed }]
        - timeout: 45m
```

## Outputs

| Value | What is kept |
|-------|--------------|
| `assistant_last_message` | the worker's last answer, as `umbel read` gives it |
| `file:PATH` | the contents of a file |

The copy umbel keeps on disk has `[REDACTED]` in place of [every secret](cli-reference.md#redact). A later step's prompt gets the output as it was.

## References

A prompt can hold two kinds of reference, and nothing else: no expressions, conditions or loops. Write a script that calls `umbel` when you need those.

| Reference | Value |
|-----------|-------|
| `{{ env.NAME }}` | `$NAME` where `umbel run` was started |
| `{{ steps.WORKER.outputs.KEY }}` | an output of a step that has finished |

A reference with no value fails the step before its worker starts, since a prompt with a hole in it would set the worker to the wrong task.

## State on disk

```
~/.umbel/workflows/<run-id>/       # base directory: $UMBEL_STATE
  workflow.yaml                    a copy of the file, redacted
  status.json                      running, completed or failed
  outputs/<worker>/<key>           what each step kept, redacted
```

[`umbel prune`](cli-reference.md#prune) removes the folders of runs that are over.

## A full example

Review a pull request with claude, apply the fixes with codex, then check them with a second claude worker in the fixed tree.

```yaml
workers:
  reviewer:
    cwd: ./worktrees/review
    model: sonnet
    unattended: true
  fixer:
    cwd: ./worktrees/fix
    provider: codex
    unattended: true
  verifier:
    cwd: ./worktrees/fix
    model: sonnet
    unattended: true

steps:
  - run: reviewer
    prompt: |
      Review PR #{{ env.PR_NUMBER }} and write your findings to review.md:
      the file, the line and the change each one needs.
    outputs:
      findings: file:./worktrees/review/review.md

  - run: fixer
    needs: [reviewer]
    prompt: |
      Apply these fixes, and change nothing else.

      {{ steps.reviewer.outputs.findings }}
    outputs:
      summary: assistant_last_message

  - run: verifier
    needs: [reviewer, fixer]
    prompt: |
      These findings were reported:

      {{ steps.reviewer.outputs.findings }}

      Check that each is fixed. Answer LGTM, or list what remains.
    outputs:
      verdict: assistant_last_message
```

```bash
PR_NUMBER=42 umbel run pr-pipeline.yaml
```
