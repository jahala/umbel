# Architecture audit, 26 December 2026

Scope: the whole repository at `397064b` (version 0.2.0), with its shape, its tests and
what a caller meets. Line numbers point at that commit. "Fixed" names the pull request,
and each fix has a test that failed first.

## Verdict

**On track.** The design holds, and what was wrong sat where two short-lived umbel
processes meet, or where a caller asked for one thing and got another.

## Scoreboard

| | Before | After |
|---|---|---|
| Operations | 31 files in one folder, one of 611 lines for everything about hosts | seven folders, one for each part of a worker's life |
| A new worker option | written again for each way to start a worker | written once, and a test holds it to reach a host |
| Hook scripts | strings inside TypeScript, checked by nothing | files, checked by shellcheck |
| CLI reference | held by nothing, wrong in five places | held to the program's own flags and exit codes |
| Real CLIs | claude, codex, opencode, agy | claude, codex and opencode pass on the new code. agy's account is out of quota until 31 December |
| Continuous integration | 25 of the last 28 runs passed and 3 were cancelled. No failure on `master` | the same |

## Findings

Ranked by who gets hurt and how likely it is. All are CONFIRMED: reproduced, or read in
the exact code.

### Work that goes on, or is lost

1. **Ctrl-C on `-p` or `run` left the workers running** (`faces/cli.ts:132`, `:341`). An
   unattended worker went on editing and spending after its caller had gone. *Fixed, #222.*
2. **A live worker could read as dead, and `prune` then deleted its record**
   (`adapters/tmux.ts:40`, `:132`). `/x/state` and `/x/state/` shared their records and
   not their tmux server, and a server that refused umbel counted as no workers. *Fixed, #223.*
3. **A wait that was called off swallowed the next question** (`operations/wait-input.ts:35`,
   `faces/mcp.ts:222`). It marked the question as told and had nobody to tell. *Fixed, #223.*
4. **Two sends at once arrived as one prompt, and both reported success**
   (`operations/send.ts:41`). *Fixed, #223.* They take turns.
5. **`kill` left the worker's own commands running** (`adapters/tmux.ts:305`). A CLI gives a
   background command a process group of its own, which the kill did not look for. *Fixed, #223.*
6. **A host that lost its connection left a worker nobody could reach**
   (`operations/remote.ts:218`). *Fixed, #223.* The record is written before the host is asked.
7. **`kill` could not stop a spawn that had no worker yet** (`operations/kill.ts:144`), and a
   claim left by a crash blocked its name for good. *Fixed, #223.*

### Wrong answers

8. **`-p --name w` ignored the provider, the model and the folder it was given** when `w`
   existed (`faces/p.ts:50`). Another CLI could answer, from another folder. *Fixed, #222.*
9. **`wait --file X` without `--until` said the file was there** (`faces/verbs.ts:208`).
   *Fixed, #222.*
10. **A wait could answer for the next worker of the same name** (`operations/wait.ts:65`),
    in 2 of 6 tries. *Fixed, #223.*
11. **A failed workflow always ended with exit 1**, while its help promised the reason's own
    code (`faces/cli.ts:344`). *Fixed, #222.*
12. **One host that did not answer lost the report of a whole kill** (`operations/remote.ts:486`).
    *Fixed, #222.*
13. **One missed tmux answer ended the start-up watch, and one failed `ps` ended every
    listing** (`operations/spawn.ts:274`, `operations/status.ts:123`). *Fixed, #223.*
14. **A password in `ANTHROPIC_BASE_URL` was kept in `meta.json`** (`operations/spawn.ts:178`).
    *Fixed, #223.*
15. **Comparing two long answers took 9 seconds and 1.7 GB** (`core/diff.ts`). *Fixed, #222.*

### What a reader was told

16. **The README's workflow could never finish.** It waited for a file no prompt asked for.
    *Fixed* with this review.
17. **SECURITY.md said umbel overwrites a project's `.gemini/settings.json`.** It does not.
    *Fixed* with this review.
18. **The reference left out the JSON fields and named the wrong files.** *Fixed* with this
    review, and `test/unit/cli-reference.test.ts` now holds its flags and exit codes.

### The tests

19. **The suite writes transcripts into the person's own `~/.claude/projects`**
    (`integration/cli-inproc.test.ts:124` and five more). Open, T1 below.
20. **Ten deliberate breaks of risky behaviour left every test green.** The code is right,
    and nothing would notice if it stopped being so. Open, T2 below.
21. **Some tests claim what they never check, and set-up is copied into dozens of files.**
    Open, T3 and T4 below.

## What is good, and to be protected

- The layers, which a test holds. The pure core made every move in this audit safe.
- One private tmux server, exact targets, and one door for every call, each with a limit.
- No daemon. Hooks report the end of a turn, and answers come from the transcript.
- One strict schema for each verb, shared by the command line and MCP. `--help` is made
  from the parser's own table.
- The worker's environment goes through a buffer, by a named allowlist.
- Hook scripts that treat what they are given as data.
- The session's record is written before its worker, and by rename.
- `--read-only` tries its own rules before it starts, and refuses when they do not hold.
- Tests on real processes, and one scenario run both here and on a host.

## What is left

| | Work | Owner | Done when |
|---|---|---|---|
| T1 | A test run keeps out of the person's home | executable now | a run with a fresh home leaves it empty, and a test holds that |
| T2 | A test for each of the ten breaks | executable now | each break turns a named test red |
| T3 | Tests assert what their names say | executable now | the list in finding 21 is empty |
| T4 | Shared test set-up, and test files named after their subject | executable now | one command runner, one state set-up and one fake set-up in `test/support/` |
| T5 | agy on its real CLI with the new way of typing | needs agy's quota | `UMBEL_SMOKE=1 bun run test:smoke:agy` passes |
| T6 | gemini on a real account | needs an account Google accepts | the gemini smoke tests pass |

Small, known, and left as they are, because the cure costs more than the harm:

- Two callers with a different `TMUX_TMPDIR` have two tmux servers. The reference says so.
- `prune` and `kill --purge` look once more before they delete. A spawn in the
  milliseconds after that look would lose its record.
- Ctrl-C during the start of a `-p` worker is acted on once the start is over.
- A wait on a host that is called off leaves its round on the host to end by itself, and
  a question that comes up in that round is marked as told there.

## Decisions

None needs the owner. These were made here, and [decisions.md](../decisions.md) has the
reasons:

| Question | Answer |
|---|---|
| Does `kill` end a command the worker left in the background? | Yes |
| Does a second send wait or fail? | It waits up to 30 seconds, then says so |
| Is there a limit on lines or complexity? | No. A count shows where to look and is not a goal |

## Refuted

Claims that did not hold, for whoever audits next:

- Names that differ only in case share a folder on a Mac: names are lower case.
- A hostile hook payload runs code: quotes, backticks and `$(…)` all came through as data.
- A starting CLI can read half a plugin file: none torn in 41,844 reads.
- A read-only worker can write the repository through a hard link, or by renaming it: the
  system refuses both. Renaming a folder *above* it works, and SECURITY.md now says so.
- The loop that confirms a prompt has no limit: every branch is counted or timed.
- `docs/tend` names tests that no longer exist: only in its history.
