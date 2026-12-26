window.tendMap = {
  "schema": "tend-export/4",
  "map": "docs/tend",
  "pages": [
    {
      "id": "cli-face",
      "kind": "loop",
      "title": "The same verbs from a shell",
      "dek": "A person or a script runs every verb from a shell, with an answer on stdout, everything else on stderr and an exit code that says what happened.",
      "narrative": [
        {
          "heading": "Why it exists",
          "text": "A script has no MCP client. `umbel -p` stands in for `claude -p`, and works for every provider.",
          "blocks": []
        },
        {
          "heading": "How",
          "text": "docs/cli-reference.md. One zod schema per verb in `src/faces/verbs.ts` serves the CLI and MCP.",
          "blocks": []
        }
      ],
      "shape": null,
      "pictures": {
        "drawn": [],
        "built": []
      },
      "flow": null,
      "capability": null,
      "view": null,
      "devices": [],
      "jobs": [],
      "signals": [],
      "checks": [
        {
          "id": "c1",
          "claim": "Every verb runs, refuses what it does not know, and returns its exit code",
          "method": "code",
          "who": null,
          "evidence": "test/integration/cli-inproc.test.ts",
          "reads": [],
          "state": "claimed",
          "stamp": "314139c00723d5",
          "principal": "cli"
        },
        {
          "id": "c2",
          "claim": "Every flag is in its verb's help, and the other way round",
          "method": "code",
          "who": null,
          "evidence": "test/unit/verb-help.test.ts",
          "reads": [],
          "state": "pass",
          "stamp": "31f3c3f3db26dc",
          "principal": "cli"
        },
        {
          "id": "c3",
          "claim": "`umbel -p` answers on stdout and leaves no worker it was not asked to keep",
          "method": "code",
          "who": null,
          "evidence": "test/e2e/p-mode.test.ts",
          "reads": [],
          "state": "pass",
          "stamp": "4b521729e9c03b",
          "principal": "cli"
        }
      ],
      "needs": [
        "worker-lifecycle",
        "send-and-read",
        "wait-verdict"
      ],
      "children": [],
      "for": [
        "supervisor"
      ],
      "jobEdges": [
        {
          "person": "supervisor",
          "job": "leave-it-running"
        }
      ],
      "solvedBy": [],
      "tried": [
        "2026-12-24 rewritten from the page of June 2026, which described an umbel that has since changed. The older page is in git, in docs/tend/features/."
      ],
      "releases": null,
      "release": null,
      "state": "open",
      "proof": {
        "from": [
          "cli-face"
        ],
        "pass": 2,
        "claimed": 1,
        "fail": 0,
        "human": 0,
        "open": 0
      },
      "capture": null
    },
    {
      "id": "context-bloat",
      "kind": "opportunity",
      "title": "Doing the work yourself eats the context you think with",
      "dek": "An agent that runs every step itself fills its context with output, and one that reads a worker's whole session has gained nothing by handing the work over.",
      "narrative": [],
      "shape": null,
      "pictures": {
        "drawn": [],
        "built": []
      },
      "flow": null,
      "capability": null,
      "view": null,
      "devices": [],
      "jobs": [],
      "signals": [
        "metric: the tokens umbel's tools and answers cost the caller, beside what the worker used",
        "risk: a cut answer hides the part that mattered"
      ],
      "checks": [],
      "needs": [],
      "children": [],
      "for": [
        "host-agent"
      ],
      "jobEdges": [],
      "solvedBy": [
        "send-and-read",
        "mcp-face"
      ],
      "tried": [],
      "releases": null,
      "release": null,
      "state": "desc",
      "proof": {
        "from": [],
        "pass": 0,
        "claimed": 0,
        "fail": 0,
        "human": 0,
        "open": 0
      },
      "capture": null
    },
    {
      "id": "cross-provider-gap",
      "kind": "opportunity",
      "title": "An agent cannot start another company's agent",
      "dek": "Each agent CLI is made for a person at a keyboard, so work that needs two of them needs a person to carry text between them.",
      "narrative": [],
      "shape": null,
      "pictures": {
        "drawn": [],
        "built": []
      },
      "flow": null,
      "capability": null,
      "view": null,
      "devices": [],
      "jobs": [],
      "signals": [
        "metric: a host agent runs workers on two other providers in one piece of work, with nobody at the keyboard",
        "risk: the CLIs change their screens and hooks often, and each change can stop a worker"
      ],
      "checks": [],
      "needs": [],
      "children": [],
      "for": [
        "host-agent"
      ],
      "jobEdges": [],
      "solvedBy": [
        "worker-lifecycle",
        "read-only-worker",
        "send-and-read",
        "provider-contract",
        "mcp-face",
        "cli-face",
        "workflow-file",
        "worker-on-a-host"
      ],
      "tried": [],
      "releases": null,
      "release": null,
      "state": "desc",
      "proof": {
        "from": [],
        "pass": 0,
        "claimed": 0,
        "fail": 0,
        "human": 0,
        "open": 0
      },
      "capture": null
    },
    {
      "id": "dead-worker-evidence",
      "kind": "loop",
      "title": "A dead worker leaves its evidence",
      "dek": "A worker that dies leaves its last screen and how it ended, so a post-mortem needs no second worker to watch.",
      "narrative": [
        {
          "heading": "Why it exists",
          "text": "A worker that dies leaves what a post-mortem needs, without anyone spawning another to watch. Its tmux pane outlives its process, so umbel reads the exact last screen and the exit status from the pane itself; `wait` settles `dead` with both and writes them into the session directory; `capture`, `logs`, `actions` and `read` keep answering for a dead session; `kill` leaves the directory as a tombstone unless told to purge, and `prune` sweeps tombstones. A conductor that kills on failure no longer erases the only record of why.\n\njahala/umbel#73. On 2026-09-05 a worker died and `capture` said no server was running, `read` said the transcript path was unresolved, `logs` was empty; the only way to learn the cause was a second spawn watched by hand. On 2026-09-08 two codex workers were killed by another agent mid-`apply_patch`; pleach settled the node dead and terminated the sessions, and afterwards their `~/.umbel/sessions/<name>/` directories were gone, `logs` and `actions` had nothing and `ls` no longer listed them. #63 gave `wait` a periodic pane snapshot from while the worker was alive, at most a couple of seconds behind the death; the exit status, the exact final screen and anything after `kill` are still lost.",
          "blocks": []
        },
        {
          "heading": "How",
          "text": "The pane outlives the process. `newSession` sets `remain-on-exit` on the session, so when the worker's process exits the pane stays with `#{pane_dead}` set and `#{pane_dead_status}` holding the exit status. Liveness moves from `has-session` to a `paneState` read (`display-message -p '#{pane_dead} #{pane_dead_status}'`): `spawn`'s startup check, `wait`'s liveness probe and `status`'s `alive` all use it, so a session that exists with a dead pane is dead. The capture at death is exact, because the pane is still there to capture.\n\nDeath is written down. When `wait` finds the pane dead it settles `dead` with `exitCode`, a `message` naming the exit status (the runner contract, `contracts/runner.md` on jahala/plotplot: no non-progress reason without what was observed; the reason and its exit code 125 are unchanged) and `paneSnapshot` from the dead pane and writes `events/dead` — `{at, exitCode, paneSnapshot}` — into the session directory; `status` and `ls` show `dead (exit N)`. `kill` captures the pane before tearing the session down and writes `events/dead` with `by: 'kill'`; the directory stays. `kill --purge` removes it, and `umbel prune [--older-than DURATION]` removes dead sessions' directories and their tmux remains, never a live session. `capture` answers from the pane while it remains and from `events/dead` once it is gone; `logs`, `actions` and `read` answer from the kept events and the transcript path when it was recorded.\n\nThe fake grows a death. `fake-claude.sh` takes `FAKE_CLAUDE_DIE_MS` and `FAKE_CLAUDE_EXIT_CODE`: mid-turn it prints a last line, sleeps that long and exits with that status, so integration and e2e tests see a real death with a real pane.\n\nThe record is umbel's own, not tmux's. `spawn` launches the worker through a small wrapper script umbel installs beside its hooks (`<state>/hooks/exec.sh`): it runs the worker's argv, and at the moment the process ends — by exit or by signal, the wrapper trapping its own — it writes `events/exit` (`{exitCode}` or `{signal}`, the signal by name) into the session directory, then ends with the same status. The dead path reads that record first; tmux's `pane_dead_status` and `pane_dead_signal` are the fallback when the record is absent, never the source, so no tmux version is special-cased. Ruled by the umbrella on 2026-09-16 after ubuntu's tmux 3.4 recorded no status for a worker that had exited 3 (jahala/umbel#91).",
          "blocks": []
        }
      ],
      "shape": null,
      "pictures": {
        "drawn": [],
        "built": []
      },
      "flow": null,
      "capability": null,
      "view": null,
      "devices": [],
      "jobs": [],
      "signals": [],
      "checks": [
        {
          "id": "c1",
          "claim": "A worker's tmux pane outlives its process: `newSession` sets `remain-on-exit`, `paneState` reports `{dead: true, exitCode}` after the process exits while the session still exists, and `spawn`'s startup check and `wait`'s liveness probe read `paneState`, not `has-session`",
          "method": "code",
          "who": null,
          "evidence": "test/integration/tmux-remain-on-exit.test.ts",
          "reads": [],
          "state": "pass",
          "stamp": "607338c57a5a16",
          "principal": "cli"
        },
        {
          "id": "c2",
          "claim": "When the worker dies mid-turn, `wait` settles `dead` with `exitCode`, a `message` naming the exit status, and an exact `paneSnapshot` taken from the dead pane; writes `events/dead` ({at, exitCode, paneSnapshot}) into the session directory; and `status` and `ls` show `dead (exit N)`",
          "method": "code",
          "who": null,
          "evidence": "test/integration/wait-dead-evidence.test.ts",
          "reads": [],
          "state": "pass",
          "stamp": "055bf1c6880b7a",
          "principal": "cli"
        },
        {
          "id": "c3",
          "claim": "`kill` writes `events/dead` ({at, by: 'kill', paneSnapshot} captured before the session is torn down) and keeps the session directory; `kill --purge` removes it; for a dead session `capture` answers from the pane while it remains and from `events/dead` after, and `logs`, `actions` and `read` answer from the kept directory",
          "method": "code",
          "who": null,
          "evidence": "test/integration/kill-tombstone.test.ts",
          "reads": [],
          "state": "pass",
          "stamp": "b66a7e74afcb87",
          "principal": "cli"
        },
        {
          "id": "c4",
          "claim": "`umbel prune [--older-than DURATION]` removes dead sessions' directories and tmux remains and never touches a live session; docs/cli-reference.md states the lifecycle — the pane kept after death, `exitCode` on `dead`, the tombstone, `--purge`, `prune`",
          "method": "code",
          "who": null,
          "evidence": "test/integration/prune.test.ts",
          "reads": [],
          "state": "pass",
          "stamp": "0e20e7bb5a8367",
          "principal": "cli"
        },
        {
          "id": "c5",
          "claim": "Through the CLI with a fake that exits 3 mid-turn: `wait --json` exits 125 with `{\"reason\":\"dead\",\"exitCode\":3,\"message\":…,\"paneSnapshot\":…}`, `capture`, `logs` and `read` still answer, `kill` leaves the directory with `events/dead`, `kill --purge` removes it, and `prune` sweeps a killed session",
          "method": "code",
          "who": null,
          "evidence": "test/e2e/dead-worker.test.ts",
          "reads": [],
          "state": "pass",
          "stamp": "6f4067f",
          "principal": "cli"
        },
        {
          "id": "c6",
          "claim": "The worker's exit status or signal is recorded by umbel's own wrapper into `events/exit` at the moment the process ends, on any platform; the dead path, `kill`'s tombstone and `status` read that record first and tmux's pane status only as a fallback; a fake that exits 3 and one killed by SIGTERM are read as such even when tmux records nothing",
          "method": "code",
          "who": null,
          "evidence": "test/integration/exit-record.test.ts",
          "reads": [],
          "state": "pass",
          "stamp": "b357559794fcb8",
          "principal": "cli"
        }
      ],
      "needs": [],
      "children": [],
      "for": [
        "host-agent"
      ],
      "jobEdges": [
        {
          "person": "host-agent",
          "job": "quiet-worker"
        }
      ],
      "solvedBy": [],
      "tried": [
        "2026-09-11 shaped from jahala/umbel#73 and its comment as the last loop of the tier-one order. Decided: `remain-on-exit` on the tmux session rather than a faster capture poll — the pane at the moment of death is exact and the exit status comes from tmux for free, and no poll can be exact. Decided: `kill` keeps the directory by default (a tombstone is small: meta, events, a capture) and `--purge` opts out, because the callers that kill on failure — pleach among them — are precisely the ones that need the record afterwards; `prune` is the sweep. Scoped out: keeping the provider's own log (codex's sqlite journals) — outside umbel's state.",
        "2026-09-16 (c1 dw.pane, transcribed from the worker's transcript — umbel read returned nothing at Stop, umbel#86) c1 GREEN verified — `bun run check` exit 0 twice (868 pass, typecheck and biome clean; the 7 biome warnings are pre-existing in startup-dialogs.ts and the gemini tests), no red to fix, implementation unchanged from the previous phase: remain-on-exit set before new-session in one invocation, paneState via `list-panes -s`, spawn/wait/status/send and the startup-dialog loop all reading it. Next worker: dead sessions now keep their tmux server alive until kill/prune (c3/c4 own that), and a test run aborted mid-spawn can leave a dead session on its test socket; c2 still owns exitCode/message/paneSnapshot and events/dead on wait.",
        "2026-09-16 (c2 dw.wait, transcribed from the worker's transcript — umbel read returned nothing at Stop, umbel#86) GREEN — `bun run check` exits 0 (871 pass, typecheck and biome clean; the 7 biome warnings are pre-existing in startup-dialogs/gemini tests, untouched); implementation is core/death.ts + DeadEventSchema + pane_dead_signal + fs-state writeDead/readDead + wait capturing the dead pane with lastAlivePane as fallback + status.dead + `dead (exit N)` on ls/status and exitCode on CLI --json and MCP; rejected carrying the signal in events/dead and StatusEntry (the check fixes that shape and the pane snapshot already holds tmux's `Pane is dead (signal term, …)` line) and left docs/cli-reference.md to c4; c3 should reuse writeDead/readDead for the kill tombstone and set `at` itself, s",
        "2026-09-16 (c3 dw.kill, transcribed from the worker's transcript — umbel read returned nothing at Stop, umbel#86) GREEN for c3 — `bun run check` exits 0 (876 pass, typecheck and biome clean; the 7 biome warnings are pre-existing in startup-dialogs.ts and the gemini tests). Restored the state-dir assertion in kill.test.ts's first case with the inverted expectation (directory kept) rather than leaving it dropped, so the operation-level test still pins both halves of the new default while kill-tombstone.test.ts pins the tombstone contents through the CLI. Rejected keeping a `--keep-state` alias (backward-compat shim, and the default inverted anyway) and rejected matching tmux's \"no server running\" stderr inside the capture operation — it would drag adapter error text across a layer bounda",
        "2026-09-16 (c4 dw.prune, transcribed from the worker's transcript — umbel read returned nothing at Stop, umbel#86) GREEN — `bun run check` exits 0 (880 pass, 0 fail); prune is an operation over `paneState` + `kill({purge:true})`, wired to CLI (`--older-than`) and MCP (`olderThan`) off one zod schema, with the Lifecycle / `wait` / `prune` doc sections. Rejected a bare `killSession` + `rmSession` (the node's literal wording): it orphans `meta.providerFiles` in the worker's cwd for any worker that crashed without going through `kill`, and prune deletes the only record of where those files are — cost is one wasted `capture-pane` per swept session inside `kill`'s `recordDeath`. Rejected `--json` for prune (MCP is the machine surface). Next worker: a directory whose `meta.json` cannot be pars",
        "2026-09-16 (c5 dw.e2e, transcribed from the worker's transcript — umbel read returned nothing at Stop, umbel#86) green phase — `bun run check` exits 0 (883 pass, 0 fail) with the two changes from the implement phase unchanged: src/faces/cli.ts adds `paneSnapshot` to the `wait --json` payload for every reason that carries one (matching the MCP face, which already did), and test/smoke/helpers.ts makeCleanupGuard now uses the `kill` operation with `purge: true` rather than the `killSession` adapter. Verified biome clean on all three touched/created files; the 7 remaining biome warnings are pre-existing non-null assertions in the gemini test files, untouched by this diff and warnings not errors. No sibling check read red — the four integration suites for this loop (tmux-remain-on-exit, wa",
        "2026-09-16 the landing held on the ubuntu runner (jahala/umbel#91: tmux 3.4 recorded no status for the fake's deaths while a bare pane's status was recorded); the umbrella ruled: record the exit status and signal through umbel's own wrapper into the events directory, platform-independent, tmux's pane status a fallback never the source — one more node on this branch, red test first, then land by rebase on green. Shaped as c6, conducted alone from a one-node sub-plan on the branch tip (its audit verifies the whole page).",
        "2026-09-16 (c6 dw.record, transcribed from the worker's transcript — umbel read returned nothing at Stop, umbel#86; the latest dated line the worker wrote is its implement phase's) c6 IMPLEMENT: added the `exec.sh` wrapper, installed by `src/adapters/hooks.ts`, which runs the worker as a background job with `<&0`. It forwards HUP, TERM, USR1 and USR2 but remembers only HUP and TERM; INT and QUIT get a no-op trap because the terminal already delivers them to the whole group. It writes events/exit atomically, never creates the events dir, then exits or re-raises the same way. `spawn` puts the wrapper in front of the argv and clears an old events/exit. `readExit`/`clearExit` and `ExitRecordSchema` were added, plus `src/operations/death-record.ts` `readDeathCause` (record first, tmux as fallback), used by wait's settle loop (which now polls both), kill's"
      ],
      "releases": null,
      "release": null,
      "state": "done",
      "proof": {
        "from": [
          "dead-worker-evidence"
        ],
        "pass": 6,
        "claimed": 0,
        "fail": 0,
        "human": 0,
        "open": 0
      },
      "capture": null
    },
    {
      "id": "host-agent",
      "kind": "persona",
      "title": "The host agent",
      "dek": "An agent in the middle of real work that needs another agent, often from another company, and has little context to spare for running it.",
      "narrative": [],
      "shape": null,
      "pictures": {
        "drawn": [],
        "built": []
      },
      "flow": null,
      "capability": null,
      "view": null,
      "devices": [],
      "jobs": [
        {
          "text": "When my work needs what another company's model is good at, I want to start its CLI as a worker and steer it, so I can use both without a person carrying text between terminals.",
          "source": "pleach's builds on this repository, September to December 2026",
          "id": "second-model"
        },
        {
          "text": "When a worker goes quiet, I want one answer about whether it is done, asking, stuck or dead, so I can act instead of waiting out a timeout.",
          "source": "issues 67, 105, 117 and 166",
          "id": "quiet-worker"
        },
        {
          "text": "When a worker is done, I want its answer and a short account of what it did, so I can judge it without reading its whole session.",
          "source": "issues 97 and 115",
          "id": "its-answer"
        },
        {
          "text": "When I send a worker to judge something, I want it unable to change it, so I can trust that the tree is as I left it.",
          "source": "issue 92",
          "id": "trust-the-tree"
        },
        {
          "text": "When I have not used umbel before, I want to learn it from what my tools already show, so I can start without paying for a manual in every session.",
          "source": "issue 85",
          "id": "learn-it"
        }
      ],
      "signals": [],
      "checks": [],
      "needs": [],
      "children": [],
      "for": [],
      "jobEdges": [],
      "solvedBy": [],
      "tried": [],
      "releases": null,
      "release": null,
      "state": "desc",
      "proof": {
        "from": [],
        "pass": 0,
        "claimed": 0,
        "fail": 0,
        "human": 0,
        "open": 0
      },
      "capture": null
    },
    {
      "id": "mcp-face",
      "kind": "loop",
      "title": "Seven tools an agent can hold in its head",
      "dek": "An agent that mounts umbel gets seven tools for under 900 tokens, and the rest of the reference when it asks for it.",
      "narrative": [
        {
          "heading": "Why it exists",
          "text": "Tool descriptions are paid for in every session, used or not. Thirteen tools cost 2,227 tokens (D-13).",
          "blocks": []
        },
        {
          "heading": "How",
          "text": "`src/faces/mcp.ts` holds the tools and `src/faces/mcp-help.ts` what `umbel_help` answers.",
          "blocks": []
        }
      ],
      "shape": null,
      "pictures": {
        "drawn": [],
        "built": []
      },
      "flow": null,
      "capability": null,
      "view": null,
      "devices": [],
      "jobs": [],
      "signals": [],
      "checks": [
        {
          "id": "c1",
          "claim": "The tools cost what garden.json says, within 900 tokens",
          "method": "code",
          "who": null,
          "evidence": "test/integration/garden.test.ts",
          "reads": [],
          "state": "pass",
          "stamp": "e8b024ea5a6d46",
          "principal": "cli"
        },
        {
          "id": "c2",
          "claim": "The server lists its tools, answers calls, and exits when its client goes",
          "method": "code",
          "who": null,
          "evidence": "test/e2e/mcp-smoke.test.ts",
          "reads": [],
          "state": "pass",
          "stamp": "09ab8e63ec9fd2",
          "principal": "cli"
        },
        {
          "id": "c3",
          "claim": "Every field a tool declares reaches the operation, and an unknown one is refused",
          "method": "code",
          "who": null,
          "evidence": "test/integration/mcp-inproc.test.ts",
          "reads": [],
          "state": "pass",
          "stamp": "5a207b8e241634",
          "principal": "cli"
        },
        {
          "id": "c4",
          "claim": "`umbel_help` covers the lifecycle, workflows and every provider",
          "method": "code",
          "who": null,
          "evidence": "test/unit/mcp-help.test.ts",
          "reads": [],
          "state": "claimed",
          "stamp": "a66036523963a4",
          "principal": "cli"
        }
      ],
      "needs": [
        "worker-lifecycle",
        "send-and-read",
        "wait-verdict"
      ],
      "children": [],
      "for": [
        "host-agent"
      ],
      "jobEdges": [
        {
          "person": "host-agent",
          "job": "learn-it"
        }
      ],
      "solvedBy": [],
      "tried": [
        "2026-12-24 rewritten from the page of June 2026, which described an umbel that has since changed. The older page is in git, in docs/tend/features/."
      ],
      "releases": null,
      "release": null,
      "state": "open",
      "proof": {
        "from": [
          "mcp-face"
        ],
        "pass": 3,
        "claimed": 1,
        "fail": 0,
        "human": 0,
        "open": 0
      },
      "capture": null
    },
    {
      "id": "opencode-config-survives",
      "kind": "loop",
      "title": "The user's opencode config survives a spawn",
      "dek": "A spawn with the opencode provider never reads or writes the user's `opencode.jsonc`, so nothing in it can be lost or stop a worker.",
      "narrative": [
        {
          "heading": "Why it exists",
          "text": "A spawn with the opencode provider leaves the user's `opencode.jsonc` alone: umbel never reads or writes it, so no comment, provider block or syntax error in it can be lost or stop a worker. umbel's plugin lives in opencode's own plugin directory. A `--model` that opencode does not list refuses the spawn before a worker exists, so a request for a free local model can never silently become a paid remote one.\n\njahala/umbel#53. umbel once registered its plugin inside `opencode.jsonc` and parsed the file with `JSON.parse`; a single `//` comment turned the config into `{}`, and the file was rewritten without the user's providers, models or settings. The worker then bound to whatever provider opencode falls back to, with whatever credential the environment carried.",
          "blocks": []
        },
        {
          "heading": "How",
          "text": "The plugin is one file, `$XDG_CONFIG_HOME/opencode/plugin/opencode-stop.ts`, which opencode 1.18.18 loads on every launch (umbel#124). `installGlobalPlugin` writes it when it is missing or differs, and touches nothing else there.\n\n`ModelUnknownError` (provider, model, the listed ids; named `OpencodeModelUnknownError` until umbel#113) is a typed error in `src/core/errors.ts`, thrown by `spawn` after consulting `opencode models` (one `provider/model` id per line, about half a second on the real binary) and mapped to exit 2 like an unknown provider. The probe runs the same binary the launch will use (the `claudeBin` override, which the CLI takes from `UMBEL_CLAUDE_BIN` for every provider), so the fake binary answers it in tests.\n\nThe fake grows the `models` verb. `test/fixtures/fake-opencode.sh models` prints a fixed list, so integration and e2e tests exercise the check without the real binary; the smoke suite is not touched.",
          "blocks": []
        }
      ],
      "shape": null,
      "pictures": {
        "drawn": [],
        "built": []
      },
      "flow": null,
      "capability": null,
      "view": null,
      "devices": [],
      "jobs": [],
      "signals": [],
      "checks": [
        {
          "id": "c1",
          "claim": "Two spawns from two state roots, over a commented `opencode.jsonc` and over one that does not parse, leave the file byte-identical with its mtime unmoved, and share one plugin file; another version of the plugin is replaced; with no config, none is created",
          "method": "code",
          "who": null,
          "evidence": "test/integration/opencode-config-untouched.test.ts",
          "reads": [],
          "state": "pass",
          "stamp": "f193847d824423",
          "principal": "cli"
        },
        {
          "id": "c2",
          "claim": "The plugin umbel ships, run as opencode runs it, marks a turn's start, a permission prompt and the turn's end, acts only for the first session it saw, and writes nothing for an opencode the user runs",
          "method": "code",
          "who": null,
          "evidence": "test/integration/opencode-plugin.test.ts",
          "reads": [],
          "state": "pass",
          "stamp": "79c5bcaa18a2f5",
          "principal": "cli"
        },
        {
          "id": "c3",
          "claim": "`spawn` with the opencode provider and a model consults `opencode models` before launching; a model not listed rejects with `ModelUnknownError` naming the model and the ids that exist, with no session created; a listed model launches with `-m`",
          "method": "code",
          "who": null,
          "evidence": "test/integration/opencode-model-check.test.ts",
          "reads": [],
          "state": "pass",
          "stamp": "7b000b7262a4ba",
          "principal": "cli"
        },
        {
          "id": "c4",
          "claim": "docs/cli-reference.md and the `umbel_help` providers topic say umbel never reads or writes `opencode.jsonc`, and that an unlisted model refuses the spawn with exit 2",
          "method": "code",
          "who": null,
          "evidence": "test/unit/opencode-config-doc.test.ts",
          "reads": [],
          "state": "pass",
          "stamp": "fb2517d287e1c8",
          "principal": "cli"
        },
        {
          "id": "c5",
          "claim": "Through the CLI with the fake opencode binary, a commented config survives a spawn byte for byte, an unlisted model exits 2 with no session, and a listed one spawns",
          "method": "code",
          "who": null,
          "evidence": "test/e2e/opencode-config.test.ts",
          "reads": [],
          "state": "pass",
          "stamp": "fc28a85cde9e27",
          "principal": "cli"
        }
      ],
      "needs": [],
      "children": [],
      "for": [
        "host-agent"
      ],
      "jobEdges": [
        {
          "person": "host-agent",
          "job": "second-model"
        }
      ],
      "solvedBy": [],
      "tried": [
        "2026-09-11 shaped from jahala/umbel#53 as the first loop of the umbrella's tier-one order; the issue's five suggested fixes become six checks (parse and preserve, refuse, idempotence, model check, docs, e2e); its sixth (document the hazard) is the docs check. Decided: `jsonc-parser` as a dependency rather than a hand-rolled JSONC editor — the issue's own suggestion, pure JS, and the only way to preserve comments on write without inventing a parser. Decided: the model probe is a spawn-time `opencode models` call on the same binary the launch uses (half a second on the real binary), so a wrong model costs a probe, never a worker. Scoped out: the issue's side note that `umbel read` reports a live session dead before its first session id — its own issue.",
        "2026-09-11 (c1 oc.parse, transcribed from the handback pleach kept beside the receipt) GREEN c1: re-ran bun run check (exit 0, 799 pass, 0 fail) and weeder check --strict (exit 0; its only finding is D1 on package.json for the jsonc-parser@3.3.1 dependency the check requires, so it stays in this change); no new code changed in this phase; the test file no longer shows in the working-tree diff, so it seems already in HEAD; the next worker owns the integration proof that installGlobalPlugin refuses an unparsable opencode.jsonc before tmux and leaves it byte-identical.",
        "2026-09-11 (c2 oc.refuse, transcribed from the handback pleach kept beside the receipt) GREEN for c2: bun run check exits 0 (804 pass, 0 fail) with no further edits. The diff is the one-line \"or move it aside\" message change in src/core/errors.ts and the explicit exit-1 mapping in src/faces/cli.ts. The RED test was committed by the conductor as 3a6c549. The refused spawn never creates a session dir because spawn installs the plugin before ensureSessionDir and newSession.",
        "2026-09-11 (c3 oc.idempotent, transcribed from the handback pleach kept beside the receipt) GREEN: bun run check exits 0 (807 pass, 0 fail) with no further changes needed; the diff against the red commit 3059961 is the $schema line in mergeOpencodePluginConfig's fresh-file branch plus one comment in test/unit/opencode-install.test.ts. The 7 biome warnings are older non-null assertions in test/unit/providers/gemini.test.ts, untouched here. Still open for its own issue: installGlobalPlugin's non-atomic writeFile lets two concurrent first spawns clobber the user's config (fix: write a temp file and rename it).",
        "2026-09-11 (c4 oc.model, transcribed from the handback pleach kept beside the receipt) GREEN c4. `bun run check` exit 0 (812 pass, 0 fail) and `weeder check --strict` found nothing, so no code changed in this phase; the diff is the five IMPLEMENT files (errors.ts, opencode.ts, types.ts, cli.ts, spawn.ts). The c5 docs worker must document both exits: 2 for OpencodeModelUnknownError and 1 for ModelListUnavailableError when the `opencode models` probe itself fails.",
        "2026-09-11 (c5 oc.docs, transcribed from the handback pleach kept beside the receipt) GREEN for c5: `bun run check` exited 0 (816 pass) with only the IMPLEMENT doc edits in the tree (docs/cli-reference.md, docs/workflows.md, src/faces/mcp-help.ts); no code or test changes were needed. Note for the next worker: keep any check log in .loop-scratch/, not the repo root.",
        "2026-09-11 (c6 oc.e2e, transcribed from the handback pleach kept beside the receipt) Resumed from the quarantined attempt: removed the tracked BLOCKED.md with `git rm`, since the proof phase drops the red gate it described. Kept test/e2e/opencode-config.test.ts unchanged; it drives the real CLI entry with fake-opencode.sh via UMBEL_CLAUDE_BIN, XDG_CONFIG_HOME and UMBEL_STATE under a tmp dir, and real tmux. It covers the issue's Case A (exit 0, every line and the comment kept, plugin appended), a broken file (exit 1, `<path>:4:3`, bytes identical, no session), an unlisted model (exit 2, model named, absent from `umbel ls`, config untouched), `/* */` comments and trailing commas with a second spawn that doesn't move the mtime, and a listed model (exit 0, sess",
        "2026-10-22 changed (jahala/umbel#124): the mechanism moved, the goal did not. umbel no longer inserts its plugin path into `opencode.jsonc`; each state root used to add a permanent entry, and opencode loading an old, unguarded copy defeated the umbel#118 fix. The plugin is now one file in opencode's global plugin directory, and spawn removes the entries an older umbel added, preserving every other byte. c1's claim now names `removeUmbelPluginEntries`; c4's names `ModelUnknownError`, the rename from umbel#113.",
        "2026-12-24 changed: umbel no longer touches opencode.jsonc at all. The one-time removal of entries an older umbel added is gone with its jsonc-parser dependency, since no install still carries one (0 found on the only machine that ran it). The checks that pinned the parser, the refusal and the in-place edit are replaced by one that the file is left alone."
      ],
      "releases": null,
      "release": null,
      "state": "done",
      "proof": {
        "from": [
          "opencode-config-survives"
        ],
        "pass": 5,
        "claimed": 0,
        "fail": 0,
        "human": 0,
        "open": 0
      },
      "capture": null
    },
    {
      "id": "prompt-lands",
      "kind": "loop",
      "title": "The prompt lands, or the send fails",
      "dek": "A worker is ready when its input line is idle and nothing is still arriving, and a prompt is sent when the worker has taken it.",
      "narrative": [
        {
          "heading": "Why it exists",
          "text": "A worker is ready when its input line is idle and nothing is still arriving, and a prompt is sent when the worker has taken it. `spawn` declares codex ready only once the idle prompt line is on the pane, no startup dialog is pending and the pane has settled; dialogs that appear late are still dismissed. `send` confirms the turn started — while the pasted prompt still sits in the input box after the submitting Enter, Enter is sent again, a bounded number of times — and fails with a typed error carrying the pane when it never lands, so no conductor waits thirty minutes on a turn that never began.\n\njahala/umbel#77. On 2026-09-10 a codex 0.154.0 auditor under pleach received its prompt as a paste and never ran it: ten minutes later the pane still showed `› [Pasted Content 1125 chars]`, no turn, no stop hook. Recorded through umbel on 2026-09-11 (`.loop-scratch` captures, to become the fixture): `spawn` returns 1.1 s after launch, on the first banner frame with `model: loading`; the banner re-renders twice more over the next three seconds, the usage-limit line (`You have 3 usage limit resets available`) arrives two seconds in, and on one launch the workspace-trust dialog (`Do you trust the contents of this directory? › 1. Yes, continue`) appeared after the banner — after `readyMatch` had fired and the dialog loop had returned — and stayed on the pane. A prompt pasted into that window is typed onto a screen that is still being built.",
          "blocks": []
        },
        {
          "heading": "How",
          "text": "Ready means idle and settled. codex's `readyMatch` becomes the idle prompt line (`› Ask Codex to do anything`, or the older `Implement {`), and the provider declares `readySettleMs` (codex: 1500). `dismissStartupDialogs` returns only when `readyMatch` holds, no dialog is pending, and the pane has not changed for the settle window — dismissing any dialog that appears meanwhile. The recorded 0.154.0 frames are a fixture the unit test replays through the tmux dependency. The fakes print their provider's ready line at start, and the dialog loop runs for fakes too, so the e2e path is the real startup path.\n\nSend confirms. After the submitting Enter, `send` re-reads the pane; while the provider's `pendingInputMatch` (codex: `[Pasted Content N chars]`) still matches after a short grace, it sends Enter again, at most three times. If the prompt is still pending after the bound, `send` throws `SendNotSubmittedError` (session, pane snapshot), mapped to exit 1 with the pending input line in the message; nothing further is typed.\n\nA provider whose TUI can lose the paste outright declares `turnStartEvent`: a file its hook touches when a submitted prompt starts a turn. `send` snapshots that file before typing and, when it has not advanced in 10 s, throws `SendTurnNotStartedError` (session, pane snapshot), mapped to exit 1. Providers that declare neither signal are unchanged. opencode 1.18.18 lost the first prompt this way: its autoupdate modal opened over the TUI and held the keyboard, so the paste and the Enter reached the modal and no turn started (umbel#116). Its launch env now sets `OPENCODE_DISABLE_AUTOUPDATE=1`, and the plugin touches `events/turn-start` on `session.status` busy. Claude lost it differently (umbel#121): sending the moment spawn returned, its TUI could read the pasted text and the Enter as one gulp while startup work was still settling, leaving the whole prompt in the input box unsent. Claude now declares `submitDelayMs: 750` (the same pause codex uses) and `turnStartEvent: 'turn-start'`, touched by a `UserPromptSubmit` hook, so a lost prompt still fails loudly. While a turn-start wait is open, `send` also checks the worker's pane, so a worker that dies in the window reports its death rather than a prompt that never landed.\n\nThe fake grows the race. `fake-codex.sh` takes `FAKE_CODEX_SWALLOW_ENTERS=N` (print `› [Pasted Content N chars]` and require N further Enters before the turn runs) and `FAKE_CODEX_STARTUP=0154` (render the recorded sequence: banner, the usage line a second later, the trust dialog a second after that, idle prompt on Enter).",
          "blocks": []
        }
      ],
      "shape": null,
      "pictures": {
        "drawn": [],
        "built": []
      },
      "flow": null,
      "capability": null,
      "view": null,
      "devices": [],
      "jobs": [],
      "signals": [],
      "checks": [
        {
          "id": "c1",
          "claim": "`watchStartup` declares codex ready only when the idle prompt line is on the pane, no startup dialog is pending and the pane has been unchanged for `readySettleMs`; replaying the recorded 0.154.0 frames (banner with `model: loading`, re-renders, the usage-limit line, the late trust dialog) it dismisses the dialog with Enter and returns only after the final frame settles",
          "method": "code",
          "who": null,
          "evidence": "test/unit/codex-ready.test.ts",
          "reads": [],
          "state": "pass",
          "stamp": "24be5c941877a2",
          "principal": "cli"
        },
        {
          "id": "c2",
          "claim": "After the submitting Enter, `send` confirms the turn started: while the provider's `pendingInput` still finds the prompt in the input box after a short grace, Enter is sent again, at most three times; a fake codex that swallows the first Enter still runs its turn and `send` returns normally",
          "method": "code",
          "who": null,
          "evidence": "test/integration/send-confirm-submit.test.ts",
          "reads": [],
          "state": "pass",
          "stamp": "28fe05a78eabb9",
          "principal": "cli"
        },
        {
          "id": "c3",
          "claim": "When the pasted prompt is still pending after the bound, `send` throws `SendNotSubmittedError` naming the session and carrying the pane snapshot, mapped to exit 1 with the pending input line in the message; nothing further is typed into the worker",
          "method": "code",
          "who": null,
          "evidence": "test/integration/send-not-submitted.test.ts",
          "reads": [],
          "state": "pass",
          "stamp": "c9082ad17779a8",
          "principal": "cli"
        },
        {
          "id": "c4",
          "claim": "Through the CLI with the fake codex: `spawn` against the recorded 0.154.0 startup returns only after the trust dialog is dismissed and the prompt line has settled; `send` on a worker that swallows the first Enter exits 0 and `wait` reaches `stop`; on a worker that never takes the paste `send` exits 1 naming the pending input; docs/cli-reference.md's send section states the confirmation and its failure",
          "method": "code",
          "who": null,
          "evidence": "test/e2e/send-confirm.test.ts",
          "reads": [],
          "state": "pass",
          "stamp": "73eb001f06c9c2",
          "principal": "cli"
        },
        {
          "id": "c5",
          "claim": "A notice claude opens over a prompt is closed without a choice, and a prompt that still does not start fails with the screen quoted",
          "method": "code",
          "who": null,
          "evidence": "test/e2e/send-past-notice.test.ts",
          "reads": [],
          "state": "pass",
          "stamp": "d8f18956c5b451",
          "principal": "cli"
        }
      ],
      "needs": [],
      "children": [],
      "for": [
        "host-agent"
      ],
      "jobEdges": [
        {
          "person": "host-agent",
          "job": "second-model"
        }
      ],
      "solvedBy": [],
      "tried": [
        "2026-09-11 shaped from jahala/umbel#77 as the third loop of the tier-one order, after recording codex 0.154.0's startup through umbel twice: readiness fires on the first banner frame, the screen keeps building for three seconds, and the trust dialog can arrive after the loop has returned. Decided: readiness is idle-and-settled rather than a longer `submitDelayMs` — a delay guesses, a settled pane knows. Decided: the fakes print their ready line and go through the real dialog loop, so the e2e path stops bypassing startup. Scoped out: reading codex's provider errors from its log (0.154.0 moved it to sqlite journals; the pane carries them, see the wedged-worker loop) and a non-TUI `codex exec -` door.",
        "2026-09-15 (c1 pl.ready, transcribed from the worker's transcript — umbel read returned nothing at Stop, umbel#86) GREEN c1: `bun run check` exit 0 (850/850, typecheck and biome clean) with no further fixes needed after IMPLEMENT; `weeder check --strict` exit 0 with two T5 warnings on fake-claude.sh/fake-codex.sh, accepted because printing each provider's ready line is the change the plan specifies now that fakes run through dismissStartupDialogs; next worker: gemini fakes still take the 800 ms warm-up because gemini.ts has no verified readyMatch (needs a real 0.44 idle-prompt capture), and any new inline claudeBin fake must print its provider's ready line.",
        "2026-09-15 (c2 pl.confirm, transcribed from the worker's transcript — umbel read returned nothing at Stop, umbel#86) GREEN: reran `bun run check` on the IMPLEMENT tree (exit 0, 855 pass, 0 fail) and `weeder check --strict` (exit 0, one T5 warning on test/fixtures/fake-codex.sh, a fixture changed alongside code). No change: the fixture only gained the opt-in FAKE_CODEX_SWALLOW_ENTERS and FAKE_CODEX_STDIN_LOG, and default behaviour is byte-for-byte the old path. c3 is still open: `send` returns normally after the third extra Enter and must throw SendNotSubmittedError there. Still unverified: whether real codex 0.154 keeps `[Pasted Content N chars]` in its last 6 non-empty lines after a submit.",
        "2026-09-15 (c3 pl.not-submitted, transcribed from the handback pleach kept beside the receipt) green phase: `bun run check` exited 0 (857 pass, 0 fail) with no further changes, and `weeder check --strict` returned no results on the five-file diff (errors.ts, pending-input.ts, cli.ts, send.ts, unit pending-input test); the renamed unit test (isInputPending → pendingInputLine, first case now also checks the returned line) did not trip weeder; the c4 e2e and the docs/cli-reference.md send section are still to do.",
        "2026-09-15 (c4 pl.e2e, transcribed from the worker's transcript — the handback umbel read kept is the previous message, umbel#86) GREEN for c4: confirmed `bun run check` exit 0 (862 pass, 0 fail) on the two-file diff from IMPLEMENT — FAKE_CODEX_STARTUP=0154 in fake-codex.sh (loading banner, +1 s full banner with Tip and usage-limit line, +1 s trust dialog blocking on a stdin read logged via log_stdin, then the idle prompt line) plus the send and spawn paragraphs in docs/cli-reference.md; no production code was needed, since spawn's settle, send's bounded re-Enter and the exit-1 mapping all landed in the sibling nodes. Rejected interpolating the worker's cwd into the dialog text, because a long tmp path",
        "2026-10-21 (jahala/umbel#116) Added the turn-start signal this loop was missing for opencode. Root cause proved on real 1.18.18 under a temp state: opencode's asynchronous autoupdate check opens a modal about 2.6 s after launch and keeps it up; the modal takes the keyboard, so the first paste and Enter go to it (observed the dialog move from \"Update Available\" to \"Update Failed\" while the input box still showed \"Ask anything...\"), no turn starts, and send reported success. `OPENCODE_DISABLE_AUTOUPDATE=1` made the very first send after spawn land. The plugin now touches `events/turn-start` on `session.status` busy (verified with a probe plugin that saw the busy event at prompt submit), and `send` fails with `SendTurnNotStartedError` when no turn starts within 10 s. Scope-out: spawn does not wait for input acceptance beyond what `readyMatch` gives; disabling autoupdate removes the modal, and the send confirmation catches any other TUI that eats the first prompt. Docs updated: cli-reference send and spawn, architecture-v3, mcp-help, CLAUDE.md.",
        "2026-10-21 (jahala/umbel#121) Claude could lose the first prompt while `send` exited 0. Root cause measured on Claude Code 2.1.306 against a custom endpoint, temp state: spawn returns as soon as the ready line paints, but the input loop is still settling, and a paste plus an Enter with no gap can be consumed together, leaving the whole prompt in the input box; at 700 characters, 3 of 10 immediate sends stuck with a 0 ms gap, 0 of 10 with 750 ms, 0 of 8 after a 5 s pause. `UserPromptSubmit` was verified to fire on submit (payload carries session_id, transcript_path, cwd, prompt_id, permission_mode, prompt) and to fire at once for a prompt queued onto a running turn, so it is a valid turn-start signal. Decided: a `submitDelayMs: 750` on claude fixes the cause; the `UserPromptSubmit` hook touching `events/turn-start` makes the remaining loss fail with exit 1 instead of a false success. `pendingInputMatch` was rejected for claude: a stuck long prompt wraps, and `pendingInputLine` scans only the last six non-empty lines. Scope-out: spawn's `readyMatch` stays as it is, because a readiness rule that knows when the input accepts a submit would need a pane-level signal claude does not expose; the pause plus the confirmation cover it. Docs updated: cli-reference send, mcp-help, mcp tool description, architecture-v3, CLAUDE.md."
      ],
      "releases": null,
      "release": null,
      "state": "done",
      "proof": {
        "from": [
          "prompt-lands"
        ],
        "pass": 5,
        "claimed": 0,
        "fail": 0,
        "human": 0,
        "open": 0
      },
      "capture": null
    },
    {
      "id": "provider-contract",
      "kind": "loop",
      "title": "Five CLIs behind one contract",
      "dek": "claude, codex, gemini, opencode and agy are driven by the same verbs, and what differs between them lives in one file for each.",
      "narrative": [
        {
          "heading": "Why it exists",
          "text": "The CLIs change often. When one does, the repair should be in one place, and an option a CLI would ignore should be refused.",
          "blocks": []
        },
        {
          "heading": "How",
          "text": "docs/providers.md says what each CLI does and when it was last checked. The contract is `src/core/providers/types.ts`.",
          "blocks": []
        }
      ],
      "shape": null,
      "pictures": {
        "drawn": [],
        "built": []
      },
      "flow": null,
      "capability": null,
      "view": null,
      "devices": [],
      "jobs": [],
      "signals": [],
      "checks": [
        {
          "id": "c1",
          "claim": "A name nobody knows is refused with the list of those umbel does",
          "method": "code",
          "who": null,
          "evidence": "test/unit/providers/registry.test.ts",
          "reads": [],
          "state": "pass",
          "stamp": "603ed008019e09",
          "principal": "cli"
        },
        {
          "id": "c2",
          "claim": "Each provider says how it runs with no person there, and none opens a dialog of questions",
          "method": "code",
          "who": null,
          "evidence": "test/unit/unattended.test.ts",
          "reads": [],
          "state": "pass",
          "stamp": "6b166a01e300c1",
          "principal": "cli"
        },
        {
          "id": "c3",
          "claim": "A startup dialog is answered on the option the cursor is on, for a bounded number of tries",
          "method": "code",
          "who": null,
          "evidence": "test/integration/dismiss-dialogs.test.ts",
          "reads": [],
          "state": "pass",
          "stamp": "2adc49263d2936",
          "principal": "cli"
        },
        {
          "id": "c4",
          "claim": "Imports point one way, from the faces down to the core",
          "method": "code",
          "who": null,
          "evidence": "test/unit/layers.test.ts",
          "reads": [],
          "state": "pass",
          "stamp": "0e5975365abe6d",
          "principal": "cli"
        },
        {
          "id": "c5",
          "claim": "agy runs through its streaming mode and ends its turns like the others",
          "method": "code",
          "who": null,
          "evidence": "test/e2e/agy-provider.test.ts",
          "reads": [],
          "state": "pass",
          "stamp": "f63ce756eaa321",
          "principal": "cli"
        },
        {
          "id": "c6",
          "claim": "gemini answers turn after turn, reports a refused one, and leaves the project's own settings alone",
          "method": "code",
          "who": null,
          "evidence": "test/integration/gemini-provider.test.ts",
          "reads": [],
          "state": "pass",
          "stamp": "d4f76df05222a3",
          "principal": "cli"
        }
      ],
      "needs": [],
      "children": [],
      "for": [
        "host-agent"
      ],
      "jobEdges": [
        {
          "person": "host-agent",
          "job": "second-model"
        }
      ],
      "solvedBy": [],
      "tried": [
        "2026-12-24 rewritten from the page of June 2026, which described an umbel that has since changed. The older page is in git, in docs/tend/features/.",
        "2026-12-24 gemini: Google refuses this account, so the real 0.46.0 was run against a local server that played the model. No gemini worker could have worked before: its hooks never ran, its first prompt was lost, and its transcript was misread. All three are fixed on recordings of that run. Google's own service is still unseen."
      ],
      "releases": null,
      "release": null,
      "state": "done",
      "proof": {
        "from": [
          "provider-contract"
        ],
        "pass": 6,
        "claimed": 0,
        "fail": 0,
        "human": 0,
        "open": 0
      },
      "capture": null
    },
    {
      "id": "read-only-worker",
      "kind": "loop",
      "title": "A worker that can look but not touch",
      "dek": "A worker started with `--read-only` cannot change the repository it looks at, whatever its prompt, its CLI or a command it starts tries to do.",
      "narrative": [
        {
          "heading": "Why it exists",
          "text": "An audit worker told to change nothing ran a checkout in the conductor's own copy (#92). The next commit landed on a detached HEAD, and its push pushed nothing.",
          "blocks": []
        },
        {
          "heading": "How",
          "text": "The operating system refuses the write: seatbelt on a Mac, bubblewrap on Linux. `src/core/confine.ts` holds the rules. D-14 in docs/decisions.md says why.",
          "blocks": []
        }
      ],
      "shape": null,
      "pictures": {
        "drawn": [],
        "built": []
      },
      "flow": null,
      "capability": null,
      "view": null,
      "devices": [],
      "jobs": [],
      "signals": [],
      "checks": [
        {
          "id": "c1",
          "claim": "Every write to the repository is refused, git state included, while reads, scratch and temporary files work",
          "method": "code",
          "who": null,
          "evidence": "test/integration/read-only.test.ts",
          "reads": [],
          "state": "pass",
          "stamp": "0625305aed0030",
          "principal": "cli"
        },
        {
          "id": "c2",
          "claim": "The rules close other projects, and stay right when the repository or umbel's state sits inside an open directory",
          "method": "code",
          "who": null,
          "evidence": "test/unit/confine.test.ts",
          "reads": [],
          "state": "pass",
          "stamp": "69896932885e20",
          "principal": "cli"
        }
      ],
      "needs": [
        "worker-lifecycle"
      ],
      "children": [],
      "for": [
        "host-agent"
      ],
      "jobEdges": [
        {
          "person": "host-agent",
          "job": "trust-the-tree"
        }
      ],
      "solvedBy": [],
      "tried": [
        "2026-12-24 rewritten from the page of June 2026, which described an umbel that has since changed. The older page is in git, in docs/tend/features/.",
        "2026-12-24 Tried on the real claude, codex, opencode and agy: each finished its turn with every write to the repository refused. gemini joined them the same day, once its hooks no longer went in the directory it works in."
      ],
      "releases": null,
      "release": null,
      "state": "done",
      "proof": {
        "from": [
          "read-only-worker"
        ],
        "pass": 2,
        "claimed": 0,
        "fail": 0,
        "human": 0,
        "open": 0
      },
      "capture": null
    },
    {
      "id": "run-any-agent",
      "kind": "loop",
      "title": "Run any agent",
      "dek": "An agent or a script starts a worker from any of five coding agents, here or on another machine, and ends it without leaving anything behind.",
      "narrative": [],
      "shape": null,
      "pictures": {
        "drawn": [],
        "built": []
      },
      "flow": null,
      "capability": {
        "purpose": "An agent or a script starts a worker from any of five coding agents, here or on another machine, and ends it without leaving anything behind."
      },
      "view": null,
      "devices": [],
      "jobs": [],
      "signals": [],
      "checks": [],
      "needs": [],
      "children": [
        "provider-contract",
        "worker-lifecycle",
        "read-only-worker",
        "worker-on-a-host",
        "opencode-config-survives"
      ],
      "for": [],
      "jobEdges": [],
      "solvedBy": [],
      "tried": [],
      "releases": null,
      "release": null,
      "state": "desc",
      "proof": {
        "from": [
          "provider-contract",
          "worker-lifecycle",
          "read-only-worker",
          "worker-on-a-host",
          "opencode-config-survives"
        ],
        "pass": 30,
        "claimed": 0,
        "fail": 0,
        "human": 0,
        "open": 0
      },
      "capture": null
    },
    {
      "id": "send-and-read",
      "kind": "loop",
      "title": "Give a worker a prompt and get its answer",
      "dek": "A prompt sent to a worker is taken or the send fails, and a read returns what that worker answered, cut to the size the caller asked for.",
      "narrative": [
        {
          "heading": "Why it exists",
          "text": "Each CLI takes a paste in its own way and can lose one. The answer is written a moment after the turn ends, so a read that does not wait for it returns the one before.",
          "blocks": []
        },
        {
          "heading": "How",
          "text": "docs/architecture.md, \"A worker's life\". The transcript is the file the worker's own hook named (D-12).",
          "blocks": []
        }
      ],
      "shape": null,
      "pictures": {
        "drawn": [],
        "built": []
      },
      "flow": null,
      "capability": null,
      "view": null,
      "devices": [],
      "jobs": [],
      "signals": [],
      "checks": [
        {
          "id": "c1",
          "claim": "A send returns the mark a later wait measures from, taken before the prompt is typed",
          "method": "code",
          "who": null,
          "evidence": "test/integration/send.test.ts",
          "reads": [],
          "state": "pass",
          "stamp": "99a5e6b3e12fa8",
          "principal": "cli"
        },
        {
          "id": "c2",
          "claim": "A read at the moment of the stop returns that turn's final message",
          "method": "code",
          "who": null,
          "evidence": "test/integration/read-at-stop.test.ts",
          "reads": [],
          "state": "pass",
          "stamp": "351b89e6ecaed8",
          "principal": "cli"
        },
        {
          "id": "c3",
          "claim": "A read never returns another worker's answer",
          "method": "code",
          "who": null,
          "evidence": "test/integration/read-own-transcript.test.ts",
          "reads": [],
          "state": "pass",
          "stamp": "c7c1c2e5715a42",
          "principal": "cli"
        },
        {
          "id": "c4",
          "claim": "A long answer is cut in the middle, and `--section` or `--full` returns the rest",
          "method": "code",
          "who": null,
          "evidence": "test/unit/truncate.test.ts",
          "reads": [],
          "state": "pass",
          "stamp": "b1b843ed5a5f92",
          "principal": "cli"
        },
        {
          "id": "c5",
          "claim": "`actions` lists the tools, files, commands and errors of a session",
          "method": "code",
          "who": null,
          "evidence": "test/integration/actions.test.ts",
          "reads": [],
          "state": "pass",
          "stamp": "147569929e2548",
          "principal": "cli"
        },
        {
          "id": "c6",
          "claim": "`diff` shows what changed between two turns",
          "method": "code",
          "who": null,
          "evidence": "test/integration/diff.test.ts",
          "reads": [],
          "state": "pass",
          "stamp": "184665f03abde5",
          "principal": "cli"
        }
      ],
      "needs": [
        "worker-lifecycle",
        "provider-contract"
      ],
      "children": [],
      "for": [
        "host-agent"
      ],
      "jobEdges": [
        {
          "person": "host-agent",
          "job": "its-answer"
        }
      ],
      "solvedBy": [],
      "tried": [
        "2026-12-24 rewritten from the page of June 2026, which described an umbel that has since changed. The older page is in git, in docs/tend/features/."
      ],
      "releases": null,
      "release": null,
      "state": "done",
      "proof": {
        "from": [
          "send-and-read"
        ],
        "pass": 6,
        "claimed": 0,
        "fail": 0,
        "human": 0,
        "open": 0
      },
      "capture": null
    },
    {
      "id": "silent-workers",
      "kind": "opportunity",
      "title": "A quiet worker could be done, thinking, asking or dead",
      "dek": "An agent CLI does not say when its turn is over, and from outside, a permission prompt, a slow model and a crash all look the same.",
      "narrative": [],
      "shape": null,
      "pictures": {
        "drawn": [],
        "built": []
      },
      "flow": null,
      "capability": null,
      "view": null,
      "devices": [],
      "jobs": [],
      "signals": [
        "metric: how many waits run to their deadline when the worker had already stopped, asked or died",
        "risk: work is thrown away because a busy worker was taken for a stuck one"
      ],
      "checks": [],
      "needs": [],
      "children": [],
      "for": [
        "host-agent",
        "supervisor"
      ],
      "jobEdges": [],
      "solvedBy": [
        "wait-verdict",
        "wedged-worker",
        "dead-worker-evidence"
      ],
      "tried": [],
      "releases": null,
      "release": null,
      "state": "desc",
      "proof": {
        "from": [],
        "pass": 0,
        "claimed": 0,
        "fail": 0,
        "human": 0,
        "open": 0
      },
      "capture": null
    },
    {
      "id": "steer-and-read",
      "kind": "loop",
      "title": "Steer it and read what it did",
      "dek": "A caller gives a worker its next prompt, learns why it stopped, and reads its answer from its own transcript.",
      "narrative": [],
      "shape": null,
      "pictures": {
        "drawn": [],
        "built": []
      },
      "flow": null,
      "capability": {
        "purpose": "A caller gives a worker its next prompt, learns why it stopped, and reads its answer from its own transcript."
      },
      "view": null,
      "devices": [],
      "jobs": [],
      "signals": [],
      "checks": [],
      "needs": [],
      "children": [
        "send-and-read",
        "wait-verdict",
        "prompt-lands",
        "wedged-worker",
        "dead-worker-evidence"
      ],
      "for": [],
      "jobEdges": [],
      "solvedBy": [],
      "tried": [],
      "releases": null,
      "release": null,
      "state": "desc",
      "proof": {
        "from": [
          "send-and-read",
          "wait-verdict",
          "prompt-lands",
          "wedged-worker",
          "dead-worker-evidence"
        ],
        "pass": 30,
        "claimed": 0,
        "fail": 0,
        "human": 0,
        "open": 0
      },
      "capture": null
    },
    {
      "id": "supervisor",
      "kind": "persona",
      "title": "The developer who starts agents and leaves",
      "dek": "A developer who starts agents from a shell, a script or cron, closes the lid, and reads the results later.",
      "narrative": [],
      "shape": null,
      "pictures": {
        "drawn": [],
        "built": []
      },
      "flow": null,
      "capability": null,
      "view": null,
      "devices": [],
      "jobs": [
        {
          "text": "When I start agents from a script, I want each command to end with a code I can branch on, so I can leave them alone.",
          "source": "guessed",
          "id": "leave-it-running"
        },
        {
          "text": "When many workers have run, I want to see which are alive and clear the rest, so nothing is left running or filling the disk.",
          "source": "issues 73, 94, 153 and 170",
          "id": "tidy-fleet"
        },
        {
          "text": "When the same steps run again and again, I want them in a file, so no agent has to be told them each time.",
          "source": "guessed",
          "id": "same-again"
        }
      ],
      "signals": [],
      "checks": [],
      "needs": [],
      "children": [],
      "for": [],
      "jobEdges": [],
      "solvedBy": [],
      "tried": [],
      "releases": null,
      "release": null,
      "state": "desc",
      "proof": {
        "from": [],
        "pass": 0,
        "claimed": 0,
        "fail": 0,
        "human": 0,
        "open": 0
      },
      "capture": null
    },
    {
      "id": "umbel",
      "kind": "loop",
      "title": "umbel — the project loop",
      "dek": "Umbel lets any coding agent run other agents as its subagents, whichever company makes them. An agent can start one, give it work, watch it, answer its questions, correct it and stop it, just as a person would at the keyboard, and it works the same whichever tool the agent runs in. That rests on every unit of work being honest about its end: it hands back the worker's own words, its actions, its diff, or a typed reason it did not finish, and a worker that died, wedged or never started its turn leaves evidence. The caller owns the graph; umbel owns transport, completion detection, liveness, output parsing and provider quirks.",
      "narrative": [
        {
          "heading": null,
          "text": "This map is the tier-one order of 2026-09-12 from the umbrella (jahala/plotplot): the defects pleach hit while conducting real builds through umbel, one loop per issue, shaped checks-first and built by pleach driving umbel — umbel building umbel is the dogfood.",
          "blocks": []
        }
      ],
      "shape": null,
      "pictures": {
        "drawn": [],
        "built": []
      },
      "flow": null,
      "capability": null,
      "view": null,
      "devices": [],
      "jobs": [],
      "signals": [],
      "checks": [
        {
          "id": "c1",
          "claim": "the goal above states the real bet, not a placeholder",
          "method": "human",
          "who": null,
          "evidence": null,
          "reads": [],
          "state": "pass",
          "stamp": "822bde21ede316",
          "principal": "human:jahala"
        }
      ],
      "needs": [],
      "children": [
        "run-any-agent",
        "steer-and-read",
        "ways-in"
      ],
      "for": [
        "host-agent"
      ],
      "jobEdges": [
        {
          "person": "host-agent",
          "job": "second-model"
        }
      ],
      "solvedBy": [],
      "tried": [
        "2026-09-11 map initialized by tend2 init",
        "2026-09-11 goal written from docs/positioning.md; children are the tier-one issues in the umbrella's order: #53 (opencode config), then #67 (wedged worker), #77 (codex paste never submitted), #73 (a dead worker leaves nothing). #72 (trust dialog) closed without a loop — fixed by ab0469f before it was filed, re-verified against Claude Code 2.1.268.",
        "2026-09-11 #opencode-config-survives landed on master (501c781, jahala/umbel#80); #wedged-worker (jahala/umbel#67) placed next.",
        "2026-09-15 #wedged-worker landed on master (b772dbb, jahala/umbel#83); #prompt-lands (jahala/umbel#77) placed next, with the codex 0.154.0 startup recordings as test/fixtures/codex-0.154-startup.txt.",
        "2026-09-16 #prompt-lands landed on master (06aee5a, jahala/umbel#87); #dead-worker-evidence (jahala/umbel#73) placed last in the tier, aligned with the runner contract (contracts/runner.md on jahala/plotplot): dead keeps reason and exit code 125 and gains exitCode and a message.",
        "2026-09-18 hand hotfix, recorded as a deviation from the conducted path: `umbel read` returned nothing for codex-cli 0.154.0 sessions because the reader looked only for event_msg/agent_message, which that version no longer writes (jahala/umbel#97). Fixed by the quadrat agent on cape-town's ruling, test first from a real rollout, landed on master (3e2f5fe, jahala/umbel#99). It could not be conducted because every conducted node needs the audit lane the fault breaks; pleach relays the auditor's verdict through `read`",
        "2026-12-24 goal rewritten from the owner's own words: an agent runs and steers agents from other vendors, as a person would, whatever harness it is in. The reliable unit of work, the old goal, is what that rests on"
      ],
      "releases": null,
      "release": null,
      "state": "done",
      "proof": {
        "from": [
          "umbel"
        ],
        "pass": 1,
        "claimed": 0,
        "fail": 0,
        "human": 0,
        "open": 0
      },
      "capture": null
    },
    {
      "id": "wait-verdict",
      "kind": "loop",
      "title": "One answer about a quiet worker",
      "dek": "`wait` ends with one reason a caller can branch on: stop, input, provider-error, idle, dead or timeout.",
      "narrative": [
        {
          "heading": "Why it exists",
          "text": "Guessing from a still screen cannot tell a slow model from a stuck one. Runs have been lost both ways.",
          "blocks": []
        },
        {
          "heading": "How",
          "text": "docs/architecture.md, \"A worker's life\". The CLIs' own hooks answer first, and the screen only backs them up. The reasons are a contract with plotplot (D-5).",
          "blocks": []
        }
      ],
      "shape": null,
      "pictures": {
        "drawn": [],
        "built": []
      },
      "flow": null,
      "capability": null,
      "view": null,
      "devices": [],
      "jobs": [],
      "signals": [],
      "checks": [
        {
          "id": "c1",
          "claim": "A wait settles stop, input, idle, dead or timeout by what happened to the worker",
          "method": "code",
          "who": null,
          "evidence": "test/integration/wait.test.ts",
          "reads": [],
          "state": "pass",
          "stamp": "b15b68e1647ae9",
          "principal": "cli"
        },
        {
          "id": "c2",
          "claim": "A turn claude's provider refused ends the wait at once in claude's own words: `input` when a person has to act (a usage limit, an empty account, a sign-in), `provider-error` when trying again may work, and a refused subagent ends nothing",
          "method": "code",
          "who": null,
          "evidence": "test/e2e/refused-turn.test.ts",
          "reads": [],
          "state": "pass",
          "stamp": "b3c8fa2d69debf",
          "principal": "cli"
        },
        {
          "id": "c3",
          "claim": "A turn that codex's provider refused settles `provider-error` at once with its reason, and the next turn is judged on its own",
          "method": "code",
          "who": null,
          "evidence": "test/e2e/wait-failed-turn.test.ts",
          "reads": [],
          "state": "pass",
          "stamp": "6a207c7bcdb999",
          "principal": "cli"
        },
        {
          "id": "c4",
          "claim": "opencode's stop for a turn its provider refused settles `provider-error`, not `stop`",
          "method": "code",
          "who": null,
          "evidence": "test/e2e/opencode-turn-end.test.ts",
          "reads": [],
          "state": "pass",
          "stamp": "ff251073264a29",
          "principal": "cli"
        },
        {
          "id": "c5",
          "claim": "Each reason has its own exit code, the one the contract names",
          "method": "code",
          "who": null,
          "evidence": "test/unit/runner-contract.test.ts",
          "reads": [],
          "state": "pass",
          "stamp": "e254f2c18d8cd3",
          "principal": "cli"
        },
        {
          "id": "c6",
          "claim": "The deadline ends a wait even when tmux does not answer",
          "method": "code",
          "who": null,
          "evidence": "test/unit/wait-deadline.test.ts",
          "reads": [],
          "state": "pass",
          "stamp": "8174a9a2ad445a",
          "principal": "cli"
        },
        {
          "id": "c7",
          "claim": "A worker that sits on a sign-in screen settles `input`",
          "method": "code",
          "who": null,
          "evidence": "test/e2e/wait-sign-in.test.ts",
          "reads": [],
          "state": "pass",
          "stamp": "a836a74ca2057f",
          "principal": "cli"
        },
        {
          "id": "c8",
          "claim": "A permission prompt settles `input` as it opens, says what it would do, and one answer answers one dialog",
          "method": "code",
          "who": null,
          "evidence": "test/e2e/answer-permission.test.ts",
          "reads": [],
          "state": "pass",
          "stamp": "4d4a85c711ccfe",
          "principal": "cli"
        },
        {
          "id": "c9",
          "claim": "A stop says which commands the worker left running",
          "method": "code",
          "who": null,
          "evidence": "test/e2e/background-commands.test.ts",
          "reads": [],
          "state": "pass",
          "stamp": "b8d7bd8d5f3a8e",
          "principal": "cli"
        }
      ],
      "needs": [
        "send-and-read"
      ],
      "children": [],
      "for": [
        "host-agent",
        "supervisor"
      ],
      "jobEdges": [
        {
          "person": "host-agent",
          "job": "quiet-worker"
        },
        {
          "person": "supervisor",
          "job": "leave-it-running"
        }
      ],
      "solvedBy": [],
      "tried": [
        "2026-12-24 rewritten from the page of June 2026, which described an umbel that has since changed. The older page is in git, in docs/tend/features/."
      ],
      "releases": null,
      "release": null,
      "state": "done",
      "proof": {
        "from": [
          "wait-verdict"
        ],
        "pass": 9,
        "claimed": 0,
        "fail": 0,
        "human": 0,
        "open": 0
      },
      "capture": null
    },
    {
      "id": "ways-in",
      "kind": "loop",
      "title": "Reach it from anywhere",
      "dek": "The same verbs work from a shell, from an agent that speaks MCP, and from a file that lists the steps.",
      "narrative": [],
      "shape": null,
      "pictures": {
        "drawn": [],
        "built": []
      },
      "flow": null,
      "capability": {
        "purpose": "The same verbs work from a shell, from an agent that speaks MCP, and from a file that lists the steps."
      },
      "view": null,
      "devices": [],
      "jobs": [],
      "signals": [],
      "checks": [],
      "needs": [],
      "children": [
        "cli-face",
        "mcp-face",
        "workflow-file"
      ],
      "for": [],
      "jobEdges": [],
      "solvedBy": [],
      "tried": [],
      "releases": null,
      "release": null,
      "state": "desc",
      "proof": {
        "from": [
          "cli-face",
          "mcp-face",
          "workflow-file"
        ],
        "pass": 8,
        "claimed": 2,
        "fail": 0,
        "human": 0,
        "open": 0
      },
      "capture": null
    },
    {
      "id": "wedged-worker",
      "kind": "loop",
      "title": "A wedged worker is a failure, and a busy one is not",
      "dek": "`umbel wait` tells a worker that has stopped from one that is quietly working.",
      "narrative": [
        {
          "heading": "Why it exists",
          "text": "`umbel wait` tells a worker that has stopped from one that is quietly working. Idleness is measured across every source of activity umbel can see — the tmux pane, the session's events directory and the transcript tree, including a claude worker's subagent transcripts — so a worker whose pane is silent while a subagent works is not idle, and one whose every source is still past the threshold is, with a message naming what stayed still and for how long. A turn the provider refused is reported at once as `provider-error` with the CLI's own words, long before the idle threshold. The exit code and the JSON carry both, so a conductor can fail the attempt without a human watching the pane.\n\njahala/umbel#67. On 2026-09-09 a codex worker printed `unexpected status 404 Not Found: The model gpt-5.5 does not exist or you do not have access to it` and sat at its prompt with a live session; `wait` rode to the conductor's timeout. On 2026-09-12 the opposite: a claude worker launched a subagent and waited on it; the pane did not change for ten minutes while the subagent's transcript kept arriving under `<session-id>/subagents/`, `wait --idle-timeout 10m` answered `idle` with no message, and the conductor settled the node blocked — twenty-five minutes and the subagent's work invisible to the pane. Pane-based idleness cannot see a subagent; the transcript can.",
          "blocks": []
        },
        {
          "heading": "How",
          "text": "Stillness has three sources. The idle net already polls the pane; it now also reads the newest mtime under the session's events directory (`log`, `notification`, `stop`, `quota`) and under the transcript tree — the transcript file `resolveJsonlPath` resolves (meta, `events/transcript-path`, or the provider's discovery) and, for claude, the `<transcript dir>/<session-id>/subagents/` directory beside it. A source that cannot be resolved contributes nothing (opencode has no transcript file). The timer resets when any source moves; `idle` settles only when all of them have been still for `--idle-timeout`, and the result's `message` says so: which sources were watched and how long each has been still.\n\nA turn the provider refused is reported as such, at once and with no idle net: each CLI says so in a hook or in its transcript (see the wait-verdict page). An error line on the pane decides nothing, since the CLI may be trying again. The CLI maps `provider-error` to exit 122; `idle` keeps 123 and now carries its message the way `input` carries the prompt.\n\nThe fakes grow the shapes. `fake-claude.sh` takes `FAKE_CLAUDE_SUBAGENT_MS` (print nothing, append a line to `<session-id>/subagents/agent-fake.jsonl` every 300 ms for that long, then finish the turn) and `FAKE_CLAUDE_HANG_MS` (print nothing, write nothing, then finish); `fake-codex.sh` takes `FAKE_CODEX_RETRY_LINE` (print an error, stay still as between two tries, then finish the turn).",
          "blocks": []
        }
      ],
      "shape": null,
      "pictures": {
        "drawn": [],
        "built": []
      },
      "flow": null,
      "capability": null,
      "view": null,
      "devices": [],
      "jobs": [],
      "signals": [],
      "checks": [
        {
          "id": "c1",
          "claim": "`wait --idle-timeout` measures stillness across the pane, the session's events directory and the transcript tree (the resolved transcript and, for claude, its `<session-id>/subagents/` directory): a worker whose pane is silent while a subagent transcript keeps growing settles `stop` when its turn ends, not `idle`; a worker whose every source is still for the threshold settles `idle`",
          "method": "code",
          "who": null,
          "evidence": "test/integration/wait-idle-sources.test.ts",
          "reads": [],
          "state": "pass",
          "stamp": "a5e758a5999449",
          "principal": "cli"
        },
        {
          "id": "c2",
          "claim": "An `idle` result carries a `message` naming each source watched and how long it has been still; a source that could not be resolved is named as unresolved rather than silently omitted",
          "method": "code",
          "who": null,
          "evidence": "test/integration/wait-idle-message.test.ts",
          "reads": [],
          "state": "pass",
          "stamp": "fc56a0c5dc05e6",
          "principal": "cli"
        },
        {
          "id": "c3",
          "claim": "An error line on the pane does not end the wait: neither one claude goes on after, nor one codex is still retrying",
          "method": "code",
          "who": null,
          "evidence": "test/integration/wait-provider-error.test.ts",
          "reads": [],
          "state": "pass",
          "stamp": "3b106b030962f6",
          "principal": "cli"
        },
        {
          "id": "c4",
          "claim": "Through the CLI: `umbel wait --json --idle-timeout` exits 122 with `{\"reason\":\"provider-error\",\"message\":…}` for a turn the fake claude's provider refused, 123 with the sources message on a hung fake, and 0 with `stop` on a silent-subagent fake; docs/cli-reference.md's exit-code table, `umbel --help` and `wait`'s reference list 122 and the idle message",
          "method": "code",
          "who": null,
          "evidence": "test/e2e/wait-wedged.test.ts",
          "reads": [],
          "state": "pass",
          "stamp": "96feb8ae16d36f",
          "principal": "cli"
        }
      ],
      "needs": [],
      "children": [],
      "for": [
        "host-agent"
      ],
      "jobEdges": [
        {
          "person": "host-agent",
          "job": "quiet-worker"
        }
      ],
      "solvedBy": [],
      "tried": [
        "2026-09-11 shaped from jahala/umbel#67 and its three comments as the second loop of the tier-one order; the 2026-09-12 false idle (a claude worker waiting on a subagent) is the counter-case that makes the first check. Decided: `provider-error` is a new reason with its own exit code (122) rather than a flavour of `idle`, because a conductor should fail it at once and retry or recast, while `idle` past a threshold is a judgement it may want to make differently. Decided: detection stays inside the opt-in idle net (no pane polling without `--idle-timeout`) — the default stays off, as a long silent tool call is legitimate. Scoped out: a `status`/`ls` marker for a wedged live session, and pleach's classification of the new reason (pleach treats unknown reasons as terminal today; its own issue).",
        "2026-09-15 (c1 ww.sources, transcribed from the handback pleach kept beside the receipt) GREEN gate on the IMPLEMENT diff: bun run check exit 0 (825 pass, 0 fail) and weeder check --strict exit 0 with no results, no edits needed; the idle net compares a fingerprint of pane text plus the newest mtimes of the events dir, the transcript and claude's subagent dir, which it gets from the optional pure `AgentProvider.subagentTranscriptDir`; next worker (idle message, c2): the fingerprint parts are already separate values in `activityFingerprint` in src/operations/wait.ts, so keep a last-change time for each one to report which source stayed still and for how long; while `discoveredTranscript` is undefined (before the scan finds the file, and for opencode always) the",
        "2026-09-15 (c2 ww.message, transcribed from the worker's transcript — umbel read returned nothing at Stop, umbel#86; the first attempt settled blocked on the machine, umbel#81, and the node resumed from its quarantine) GREEN phase: re-ran `bun run check` (exit 0, 831 pass / 0 fail) and previewed `weeder check --strict` (exit 0, no findings); no code changes needed since c2's formatter (`src/core/idle.ts`) and idle wiring (`src/operations/wait.ts`) are already in HEAD 83ab0fd; the working-tree diff is only the out-of-date BLOCKED.md deletion; the 7 biome warnings are in files c2 never touched and were left alone to keep the diff inside the work.",
        "2026-09-15 (c3 ww.provider-error, transcribed from the handback pleach kept beside the receipt) GREEN: ran `bun run check` and it exited 0 (typecheck, biome, 840 tests across 67 files, 0 fail) with no further changes; the working diff is `idle.ts` matchProviderError, errorMatch on the provider contract plus claude and codex, the provider-error settle in the `waitFor` idle poll, and `test/unit/provider-error.test.ts`. The RED test and fixture changes are no longer in the working tree diff, apparently already committed. Next check: map provider-error to exit 122 in `src/faces/cli.ts`, in the help text and in `docs/cli-reference.md`.",
        "2026-09-15 (c4 ww.e2e, transcribed from the handback pleach kept beside the receipt) GREEN for c4: re-ran `bun run check` on the tree as the implement phase left it (the WAIT_EXIT_CODES table in src/faces/cli.ts, so `--json` exits with the reason's code and provider-error is 122; help text and docs/cli-reference.md list 122 and describe the idle message and the three stillness sources); it exits 0 with 845 pass and 0 fail, and every sibling check's test passes, so nothing needed fixing. The only working-tree changes are src/faces/cli.ts and docs/cli-reference.md; scratch logs are in the git-ignored .loop-scratch/. Watch for external callers (pleach) that expect `wait --json` to exit 0: they now get the reason's non-zero code.",
        "2026-12-24 codex's screen patterns removed: codex shows an error for each try it repeats, so a pause between two tries read as a failed turn. Its transcript says when it has given up (#196)."
      ],
      "releases": null,
      "release": null,
      "state": "done",
      "proof": {
        "from": [
          "wedged-worker"
        ],
        "pass": 4,
        "claimed": 0,
        "fail": 0,
        "human": 0,
        "open": 0
      },
      "capture": null
    },
    {
      "id": "worker-lifecycle",
      "kind": "loop",
      "title": "Start a worker, see it, end it",
      "dek": "A caller starts a named worker in a directory, sees what it is doing and what it changed, and ends it, with nothing left behind that nobody asked for.",
      "narrative": [
        {
          "heading": "Why it exists",
          "text": "An agent nobody can find is a subscription running for no one. An agent that inherits a whole shell carries every key in it.",
          "blocks": []
        },
        {
          "heading": "How",
          "text": "docs/architecture.md, \"A worker's life\" and \"What is on disk\".",
          "blocks": []
        }
      ],
      "shape": null,
      "pictures": {
        "drawn": [],
        "built": []
      },
      "flow": null,
      "capability": null,
      "view": null,
      "devices": [],
      "jobs": [],
      "signals": [],
      "checks": [
        {
          "id": "c1",
          "claim": "`spawn` returns once the worker is there: a live tmux session and a record of it",
          "method": "code",
          "who": null,
          "evidence": "test/integration/spawn.test.ts",
          "reads": [],
          "state": "pass",
          "stamp": "ed6049be6c89a7",
          "principal": "cli"
        },
        {
          "id": "c2",
          "claim": "A failed start leaves no session, files or record",
          "method": "code",
          "who": null,
          "evidence": "test/integration/spawn-exit-codes.test.ts",
          "reads": [],
          "state": "pass",
          "stamp": "6283ec5f78414e",
          "principal": "cli"
        },
        {
          "id": "c3",
          "claim": "A worker inherits a short named list of variables, and no value reaches a command line or the disk",
          "method": "code",
          "who": null,
          "evidence": "test/integration/spawn-env.test.ts",
          "reads": [],
          "state": "pass",
          "stamp": "2cbc7eeac9e769",
          "principal": "cli"
        },
        {
          "id": "c4",
          "claim": "A secret a worker shows reaches no file umbel writes: its last screen, a permission prompt, agy's transcript, a workflow's outputs",
          "method": "code",
          "who": null,
          "evidence": "test/e2e/secret-never-on-disk.test.ts",
          "reads": [],
          "state": "pass",
          "stamp": "128c1f1f8133fa",
          "principal": "cli"
        },
        {
          "id": "c5",
          "claim": "Redaction gives the answer the shared contract's table asks for, row by row",
          "method": "code",
          "who": null,
          "evidence": "test/unit/redact.test.ts",
          "reads": [],
          "state": "pass",
          "stamp": "9348020af06d59",
          "principal": "cli"
        },
        {
          "id": "c6",
          "claim": "No worker runs on the default tmux socket",
          "method": "code",
          "who": null,
          "evidence": "test/integration/tmux-isolation.test.ts",
          "reads": [],
          "state": "pass",
          "stamp": "7eebf0467833fe",
          "principal": "cli"
        },
        {
          "id": "c7",
          "claim": "A CLI that needs a person to sign in is refused at spawn, with exit 126",
          "method": "code",
          "who": null,
          "evidence": "test/integration/spawn-sign-in.test.ts",
          "reads": [],
          "state": "pass",
          "stamp": "f7c94bbd920a50",
          "principal": "cli"
        },
        {
          "id": "c8",
          "claim": "A codex that lost the race for its own database is started again, and any other failed start says what the CLI printed",
          "method": "code",
          "who": null,
          "evidence": "test/e2e/codex-start-race.test.ts",
          "reads": [],
          "state": "pass",
          "stamp": "8a5fcc796cd5e8",
          "principal": "cli"
        },
        {
          "id": "c9",
          "claim": "A spawn that is killed halfway leaves a worker that `ls` shows as starting and `kill` ends",
          "method": "code",
          "who": null,
          "evidence": "test/e2e/spawn-interrupted.test.ts",
          "reads": [],
          "state": "pass",
          "stamp": "f1de51c19fb070",
          "principal": "cli"
        },
        {
          "id": "c10",
          "claim": "`--clean` starts claude without the person's own setup, says so on the record, and is refused for a CLI umbel cannot promise it for",
          "method": "code",
          "who": null,
          "evidence": "test/integration/clean.test.ts",
          "reads": [],
          "state": "pass",
          "stamp": "e7a42899c6a582",
          "principal": "cli"
        },
        {
          "id": "c11",
          "claim": "`status` says whether a worker is busy, idle, asking or dead",
          "method": "code",
          "who": null,
          "evidence": "test/integration/status.test.ts",
          "reads": [],
          "state": "pass",
          "stamp": "0987e51ad464fa",
          "principal": "cli"
        },
        {
          "id": "c12",
          "claim": "`kill` ends workers by name, by prefix or by repository, and ending one twice is no error",
          "method": "code",
          "who": null,
          "evidence": "test/integration/kill-many.test.ts",
          "reads": [],
          "state": "pass",
          "stamp": "7e7c8494901b16",
          "principal": "cli"
        },
        {
          "id": "c13",
          "claim": "A worker that ignores the hangup, and the request to end, is gone when `kill` returns",
          "method": "code",
          "who": null,
          "evidence": "test/integration/kill.test.ts",
          "reads": [],
          "state": "pass",
          "stamp": "a3a542f9939f12",
          "principal": "cli"
        },
        {
          "id": "c14",
          "claim": "`prune` clears finished workflow runs, and old codex transcripts only when asked, going on past one codex will not delete",
          "method": "code",
          "who": null,
          "evidence": "test/integration/prune-stores.test.ts",
          "reads": [],
          "state": "pass",
          "stamp": "f54e384ebc69c6",
          "principal": "cli"
        }
      ],
      "needs": [
        "provider-contract"
      ],
      "children": [],
      "for": [
        "host-agent",
        "supervisor"
      ],
      "jobEdges": [
        {
          "person": "host-agent",
          "job": "second-model"
        },
        {
          "person": "supervisor",
          "job": "tidy-fleet"
        }
      ],
      "solvedBy": [],
      "tried": [
        "2026-12-24 rewritten from the page of June 2026, which described an umbel that has since changed. The older page is in git, in docs/tend/features/."
      ],
      "releases": null,
      "release": null,
      "state": "done",
      "proof": {
        "from": [
          "worker-lifecycle"
        ],
        "pass": 14,
        "claimed": 0,
        "fail": 0,
        "human": 0,
        "open": 0
      },
      "capture": null
    },
    {
      "id": "worker-on-a-host",
      "kind": "loop",
      "title": "A worker on another machine",
      "dek": "A worker runs on another machine that has umbel, and every verb follows it there by its name.",
      "narrative": [
        {
          "heading": "Why it exists",
          "text": "A laptop sleeps, and runs out of room for workers. A host is a command that runs umbel somewhere else, so nothing new listens on a port (D-8).",
          "blocks": []
        },
        {
          "heading": "How",
          "text": "docs/architecture.md, \"Hosts\". `src/operations/remote.ts` holds every verb with the local one's shape.",
          "blocks": []
        }
      ],
      "shape": null,
      "pictures": {
        "drawn": [],
        "built": []
      },
      "flow": null,
      "capability": null,
      "view": null,
      "devices": [],
      "jobs": [],
      "signals": [],
      "checks": [
        {
          "id": "c1",
          "claim": "A worker on a host answers every verb as a local one does",
          "method": "code",
          "who": null,
          "evidence": "test/e2e/host-contract.test.ts",
          "reads": [],
          "state": "pass",
          "stamp": "ae117c05fb6840",
          "principal": "cli"
        },
        {
          "id": "c2",
          "claim": "A wait on a host keeps the caller's deadline and survives a dropped round",
          "method": "code",
          "who": null,
          "evidence": "test/unit/remote-wait.test.ts",
          "reads": [],
          "state": "pass",
          "stamp": "6b8c7943e7dcfa",
          "principal": "cli"
        },
        {
          "id": "c3",
          "claim": "A prompt reaches a host on its command's stdin and never as an argument",
          "method": "code",
          "who": null,
          "evidence": "test/e2e/send-stdin.test.ts",
          "reads": [],
          "state": "pass",
          "stamp": "4152f9c995b747",
          "principal": "cli"
        }
      ],
      "needs": [
        "worker-lifecycle",
        "wait-verdict"
      ],
      "children": [],
      "for": [
        "host-agent",
        "supervisor"
      ],
      "jobEdges": [
        {
          "person": "host-agent",
          "job": "second-model"
        },
        {
          "person": "supervisor",
          "job": "leave-it-running"
        }
      ],
      "solvedBy": [],
      "tried": [
        "2026-12-24 rewritten from the page of June 2026, which described an umbel that has since changed. The older page is in git, in docs/tend/features/."
      ],
      "releases": null,
      "release": null,
      "state": "done",
      "proof": {
        "from": [
          "worker-on-a-host"
        ],
        "pass": 3,
        "claimed": 0,
        "fail": 0,
        "human": 0,
        "open": 0
      },
      "capture": null
    },
    {
      "id": "workflow-file",
      "kind": "loop",
      "title": "The same steps again, from a file",
      "dek": "`umbel run FILE` runs one prompt each for several workers in the order they need, and hands one's answer to the next.",
      "narrative": [
        {
          "heading": "Why it exists",
          "text": "Steps that repeat should not need an agent to remember them. The file stays small on purpose: retries and fan-out belong to the caller.",
          "blocks": []
        },
        {
          "heading": "How",
          "text": "docs/workflows.md is the reference. `src/core/workflow.ts` reads the file and `src/faces/workflow.ts` runs it.",
          "blocks": []
        }
      ],
      "shape": null,
      "pictures": {
        "drawn": [],
        "built": []
      },
      "flow": null,
      "capability": null,
      "view": null,
      "devices": [],
      "jobs": [],
      "signals": [],
      "checks": [
        {
          "id": "c1",
          "claim": "A file that is wrong is refused before any worker starts",
          "method": "code",
          "who": null,
          "evidence": "test/unit/workflow.test.ts",
          "reads": [],
          "state": "pass",
          "stamp": "aad8df8e873c91",
          "principal": "cli"
        },
        {
          "id": "c2",
          "claim": "Steps that need nothing from each other run together, answers pass on, and the first failure stops the run",
          "method": "code",
          "who": null,
          "evidence": "test/e2e/workflow.test.ts",
          "reads": [],
          "state": "pass",
          "stamp": "c7f1e547512ea1",
          "principal": "cli"
        },
        {
          "id": "c3",
          "claim": "The document and the schema list the same fields",
          "method": "code",
          "who": null,
          "evidence": "test/unit/workflow-docs.test.ts",
          "reads": [],
          "state": "pass",
          "stamp": "7252f1cbd95020",
          "principal": "cli"
        }
      ],
      "needs": [
        "worker-lifecycle",
        "send-and-read",
        "wait-verdict"
      ],
      "children": [],
      "for": [
        "supervisor"
      ],
      "jobEdges": [
        {
          "person": "supervisor",
          "job": "same-again"
        }
      ],
      "solvedBy": [],
      "tried": [
        "2026-12-24 rewritten from the page of June 2026, which described an umbel that has since changed. The older page is in git, in docs/tend/features/."
      ],
      "releases": null,
      "release": null,
      "state": "done",
      "proof": {
        "from": [
          "workflow-file"
        ],
        "pass": 3,
        "claimed": 0,
        "fail": 0,
        "human": 0,
        "open": 0
      },
      "capture": null
    }
  ],
  "gaps": [],
  "plan": {
    "period": "Who and why",
    "question": {
      "gap": {
        "rule": "job-unsourced",
        "page": "supervisor",
        "line": 5,
        "message": "#supervisor's job \"When I start agents from a script, I want each command to end with a code I can branch on, so I can leave them alone.\" is a guess"
      },
      "recommend": "end the job's line on docs/tend/supervisor.tend.html with ` · from <where you heard it>` (an interview, a ticket, a week of your own use) in place of ` · guessed`, once someone has said it; or, to leave it as it is, say why: `tend tried docs/tend/supervisor.tend.html \"job-unsourced: <why it waits>\"`",
      "why": "A job with a source is evidence; a guess is a bet to check before building on it.",
      "ask": "\"When I start agents from a script, I want each command to end with a code I can branch on\" is still a guess. How could we find out?",
      "suggest": "Ask The developer who starts agents and leaves about the last time it happened, or watch them."
    },
    "fix": null,
    "open": 3,
    "fixes": 0
  }
};
