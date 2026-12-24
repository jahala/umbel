# Lead audit, 24 December 2026

Scope: the whole repository at `604b00b`, and its open issues. Line numbers point at
that commit. "Fixed" means fixed by the pull request that carries this file, with a
test that failed first.

## Verdict

**On track, and safer to build on than it was.** The design holds: no daemon, a
private tmux server, answers from transcripts. What had gone wrong is that verbs grew
by addition, so one rule lived in several places and the copies disagreed. That is
where most of the bugs below came from, and several of them could end or mislead
somebody else's worker.

## Scoreboard

| | Before | After |
|---|---|---|
| Source | 13,583 lines | 10,430 lines |
| Tests | 1,270, some of which could not fail; a busy machine broke others | 1,200, all passing on a loaded machine |
| `umbel ls`, 1,027 records | 18.3 s | about 1 s |
| Runtime dependencies | 5 | 3 |
| CI | tests only, on whatever Bun was newest; never built the binary | types, lint, build, and the three suites side by side, on a pinned Bun |
| Real CLIs | claude, codex and gemini in the suite, opencode left out of it, agy absent | claude, codex, opencode and agy pass it; gemini cannot be run |
| Governing documents | described a design two versions old | rewritten: architecture, providers, engineering, decisions, roadmap |
| Known advisories in dependencies | 61 | 0 |

## Findings

Ranked by who gets hurt. All are CONFIRMED: reproduced, or read in the exact code.

### Could end or misdirect a worker

1. **Spawning a name that is running killed the running worker.** `spawn.ts:431`: the
   new session failed on the duplicate name, and the clean-up then ended the session
   and deleted the record of that name, which was the first worker's. Two spawns racing
   for a name could do the same to each other. *Fixed:* a spawn claims its name first
   and is refused when the name is taken.
2. **An unknown field was dropped, and the rest was obeyed** (#181). `umbel_kill` with
   a misspelt name and a repository killed every worker in that repository. The command
   line did the same: `kill w --dryrun` killed `w`. *Fixed:* one definition of every
   verb, and anything outside it is refused.
3. **Answering one permission approved the next one unasked.** `send.ts:162` pressed
   Enter again when the screen still looked unsent, and the screen it saw was the next
   question. *Fixed*, and checked on the real claude 2.1.358.
4. **One worker's answer could be another's.** `adapters/jsonl.ts:96` looked for a
   transcript by folder and age. *Fixed:* only the file the worker's own hook named is
   read.
5. **A reused name inherited the last worker's record**: its death, its transcript and
   its session id. *Fixed.*
6. **`-p` dropped `--permission-mode`, `--unattended`, `--env` and `--host`.**
   `cli.ts:487` passed one of them twice to a function that never read it. *Fixed.*
7. **The first opencode worker on a new machine lost its prompt.** opencode downloads
   what a new plugin needs, and its full-screen app takes a minute over that on a blank
   screen. The command that runs the real-CLI suite left opencode out, so nobody saw it.
   *Fixed:* a short opencode command does the download first, in seconds.

### Wrong or missing answers

8. **A dry run reported "killed"** (#182), `kill.ts:117`. *Fixed:* `would-kill`.
9. **`umbel_read` could show token counts and no answer** (#183), `mcp.ts:344`. The
   structured part of the reply left the text out, and some clients show only that part.
   *Fixed.*
10. **Commands failed when they met tmux as its last session ended.** *Fixed:* tried
   once more.
11. **`logs` of an unknown session printed nothing and exited 0**, bad durations and
    patterns were ignored, and a relative `--cwd` was stored as given. *Fixed.*
12. **opencode answers failed while its database was locked** (#172). *Fixed:* asked
    again.

### Slows everyone down

13. **A listing ran git for every worker that ever lived.** *Fixed:* one tmux call
    decides who is alive, and git runs for those shown.
14. **Five copies of the transcript plumbing**, one per provider. *Fixed:* one small
    reader each on shared parts. Compared with the old readers on 779 real transcripts,
    whole and cut at three points, with no difference.
15. **Killed test runs left tmux servers behind for days** (#161). *Fixed.*
16. **Tests that could not fail.** Three said `expect(true)`, others compared a function
    with itself, and the opencode plugin was tested through a hand-written copy.
    *Fixed.* The real-CLI suite was copied for each provider, and its workflow test had
    stopped parsing without anyone knowing. *Fixed:* one suite, every provider.
17. **CI did not check what ships.** No build, no lint of scripts, `bun-version: latest`
    (`ci.yml:19`), and `bun test` without the limit the package scripts use
    (`ci.yml:30`). *Fixed.*

### Documents that were not true

18. The architecture document described a design from two versions ago, the reference
    listed flags that had been removed, `SECURITY.md:22` said codex hooks are written in
    the project folder, and the README's workflow example could not run. *Fixed*, and
    the examples are now parsed by a test.
19. The product page had moved to plotplot.ai, and the old copy and links to it were
    still in the repository (#184). *Fixed.*

## What is good, and worth protecting

- **A private tmux server for each state folder.** A stray command cannot reach another
  agent's workers.
- **No daemon.** Every process is short, and the files are the state.
- **Completion from the CLI's own hook.** Screens are read only where nothing else
  exists.
- **Secrets stay off command lines**, with tests that look for them there.
- **Reasons and exit codes are a contract** with plotplot, checked by a test.
- **Tests run real tmux and real processes** against fakes that speak each CLI's format.
- **Comments carry the reason**, with the issue that taught it.

## Gap register

| Gap | Owner | Done when |
|---|---|---|
| `codex-home/` (3 GB here, 1.4 GB of it transcripts) and `workflows/` only grow | next change | `umbel prune` clears what belongs to sessions that are gone, and `--dry-run` lists it |
| Two feature maps, `docs/tend/` and `docs/tend2/` | next change | one map |
| gemini is unproven: the account is refused (#149). It also overwrites `<cwd>/.gemini/settings.json` | needs an account | the real-CLI suite passes on gemini |
| No release exists | owner | tag `v0.1.0`, and the binaries are attached |
| Green CI is not required to merge to `master` | owner | the ruleset is on |
| Two spawns that both find the claim of a killed spawn could both take the name. PLAUSIBLE, and never seen: it needs a spawn killed halfway and two more within a millisecond | accepted | |

## Questions for the owner

| Question | If you say nothing |
|---|---|
| Keep offering gemini while nobody can test it? | It stays, marked as unproven |
| Turn on the "Protect master" rule? | It stays off, and the rule stays a habit |
| Delete old codex transcripts on this Mac? | Nothing is deleted |

## Refuted, for calibration

- *"The host tests failed because of the refactor."* The machine was loaded; a fixed
  five-second limit measured that. The limit is now a hang guard.
- *"opencode needs its config repaired on each spawn."* No install still held an old
  entry, so the code went.
- *"Plain `ssh` works as a host."* It splits the prompt at its spaces. The documents now
  say so.
- *"61 advisories put umbel at risk."* Nearly all are in the web server parts of the MCP
  library. umbel speaks MCP over stdio and opens no port. All are gone anyway: the
  lock file had not been refreshed since the summer.
