# Architecture

What umbel is and how it holds together. Why it exists is in
[positioning.md](positioning.md). What each CLI does differently is in
[providers.md](providers.md). How we work on it is in
[engineering.md](engineering.md).

## What it is

umbel runs one unit of agent work and hands back a result the caller can branch
on. It drives the interactive `claude`, `codex`, `gemini` and `opencode` CLIs, and
`agy` in its streaming mode, inside tmux. One binary has three faces:

| Face | Command | For |
|---|---|---|
| Verbs | `umbel spawn`, `send`, `wait`, `read`, `kill` …, and the same verbs over `umbel mcp` | an agent or a script that supervises workers |
| One shot | `umbel -p PROMPT` | a drop-in for `claude -p` |
| Workflow | `umbel run FILE` | a small pipeline written in YAML |

Orchestration belongs to the caller. A new capability is something one worker can
do, offered on the CLI and over MCP alike.

## Principles

- **No daemon.** tmux keeps the workers alive and the filesystem keeps the state.
  Every umbel process is short-lived, and any number of them can look at the same
  worker.
- **Files are the messages.** A CLI's own hook touches a file when a turn starts,
  ends or needs a person. umbel waits on those files.
- **The transcript is the answer.** What a worker said is read from the CLI's own
  record, never from the screen. The screen is read only for things no hook
  reports: startup dialogs, sign-in screens and notices.
- **Everything has a bound.** Every call to tmux, git, ps, a provider command or a
  host has a time limit, and so does every wait.
- **Core computes, adapters touch the world.** A failure is a typed error thrown
  below and turned into an exit code or a tool answer at the face.

## Layers

```
faces/        cli  mcp  verbs  verb-help …             what a person or an agent calls
operations/   spawn/  send/  wait/  views/  cleanup/   one folder per thing umbel does
              run/  hosts/
adapters/     state/  hooks/  tmux  git  procs …       one module per outside thing
core/         session  wait  errors …  providers/      pure functions and data
```

An import may only point down, and core and operations never touch a file, a process
or the network themselves. `test/unit/repo/layers.test.ts` holds both. Operations get their
adapters as a parameter (`operations/deps.ts`), which is what lets a test pass its
own.

`operations/` is one folder for each part of a worker's life:

| Folder | Holds |
|---|---|
| `spawn/` | `plan` decides how a worker will run and refuses what cannot be done. `spawn` starts it, and undoes a start that fails |
| `send/` | typing a prompt, and the proof that the worker took it |
| `wait/` | `wait` is the loop. Each reason it can end for has a file: `input`, `death`, `failure`, `idle`, `handback` |
| `views/` | the verbs that only look: `read`, `actions`, `diff`, `capture`, `logs`, `status` |
| `cleanup/` | `kill`, and the sweep `prune` |
| `run/` | one turn from start to end (`turn`), which `-p` and a workflow's steps are made of |
| `hosts/` | the same verbs on another machine |

What two folders share stands beside them in `operations/`. Everything under the state
root is read and written by `adapters/state/`, one file for each kind of record.

Where to look:

| Question | File |
|---|---|
| What fields does a verb take? | `faces/verbs.ts`, one zod schema per verb, used by argv and MCP |
| What can a caller ask of a worker? | `core/worker-options.ts`, for spawn, `-p`, a workflow, MCP and a host alike |
| What does `--help` say? | `faces/verb-help.ts` |
| When is a wait over? | `operations/wait/wait.ts`, with a file for each reason |
| Which exit code? | `core/wait-reasons.ts` for waits, `core/errors.ts` for the rest |
| What does a provider have to answer? | `core/providers/types.ts` |
| What do the hooks write? | the scripts in `adapters/hooks/`, `adapters/state/events.ts` for the files |

## State on disk

Everything is under `$UMBEL_STATE`, by default `~/.umbel`.

```
sessions/<name>/
  meta.json              the session: provider, cwd, model, repository, start commit
  transcript.jsonl       agy only: the worker's output, redacted
  events/
    worker-session       the CLI's own session id, bound at its start
    transcript-path      where its hook says the transcript is
    session-id           opencode only: the session to export
    turn-start  stop     a turn began, a turn ended
    sent                 umbel typed a prompt
    notification         one JSON line each time the worker needs a person
    input-reported       the newest notification a wait has told its caller about
    exit                 the exit code or signal, from the launch wrapper
    dead                 what umbel saw when it found or made the worker dead
    quota                claude's status line payload
    log                  one line per event, which `umbel logs` prints
spawning/<name>          held by a spawn while it starts the worker
sending/<name>           held by a send while it types
hooks/                   the scripts every worker's CLI calls
codex-home/              the CODEX_HOME all codex workers share
gemini/                  the settings file that gives every gemini worker its hooks
hosts.json               hosts added with `umbel host add`
remote/<name>.json       a session that runs on a host
workflows/<run>/         a workflow run's file, status and outputs
```

**No secret goes in.** A worker that reads a `.env` file shows what is in it, so
everything umbel writes of a worker's output loses its secrets first: the last screen
in `dead`, the text in `notification`, agy's transcript, and a workflow's file and
outputs. `core/redact.ts` decides what is one, and follows the contract jahala/plotplot
keeps for all its tools. TypeScript calls it directly. The hook scripts run
`hooks/redact.sh`, which runs `umbel redact`. Text that cannot be redacted is not
written, while the event itself still is, so a wait still ends. What the caller reads
from a live worker is as the worker wrote it, and so are the CLIs' own transcripts.

**What removes it.** `kill` keeps a dead session's record so that it can be read,
and `kill --purge` or `prune` removes it. A spawn that reuses a dead session's name
clears the old record first. `prune` also removes the workflow runs that are over.
codex's transcripts go only by `prune --transcripts --older-than`, since they hold
whole conversations, and codex's own `delete` does it. The rest of `codex-home/`
(databases, caches, generated images) is codex's to manage.

**One spelling.** The state root is resolved to its real path before anything uses it,
since the tmux server's name comes from it. A second spelling of the same folder
would look for the workers on a server that has none.

**Claims.** umbel processes share no lock, so what only one may do to a worker at a
time is held by a file that names the process (`adapters/state/claims.ts`). It is free again
when that process is gone or ten minutes have passed, because process ids are used
again. A holder can lose its claim, and asks before each step that matters.

## A worker's life

**Spawn** refuses whatever it can before it creates anything: a bad name, an option
the provider would ignore, a missing directory, a model the CLI does not list. It
claims the name in `spawning/` so that two spawns cannot take each other's worker
down, and refuses a name whose worker is running. It writes the session's record
before the worker exists, so a spawn that is killed halfway leaves a worker that
`ls` shows as `starting` and `kill` can end (#205). The worker starts inside
`hooks/launch.sh`. Spawn then watches the screen and answers the CLI's startup
dialogs until the main screen is up. A CLI that opens on its sign-in screen is
refused. A start that fails takes back everything it made, but keeps the record of a
worker it could not end.

**Send** holds a claim on the worker, so a second send waits for its turn. It types the
prompt and returns once the worker has taken it. For a CLI whose hook reports a turn
starting, that report is the proof. Otherwise send checks that
the input box let go of the text, and presses Enter again a few times when it did
not. When the worker is showing a dialog of numbered options, the answer must be
one option's number, and send presses that key alone: an Enter after it would
answer the next dialog.

**Wait** looks at the worker until one of these holds:

| Reason | Exit | Meaning |
|---|---|---|
| `stop`, `file`, `pattern` | 0 | what the caller waited for |
| `provider-error` | 122 | the provider refused the turn, or it ended in an error |
| `idle` | 123 | nothing moved for `--idle-timeout` |
| `timeout` | 124 | the deadline passed |
| `dead` | 125 | the worker's process ended |
| `input` | 126 | it needs a person: a permission, a question, a sign-in, a usage limit |
| `aborted` | 130 | the caller stopped waiting |

The same table is pinned as a contract with jahala/plotplot in
`test/fixtures/contracts/pins.json`.

**Read** returns the turn's final message, `actions` what the worker did, and `diff`
what changed between turns. **Kill** ends the worker, and
returns once its processes are gone: tmux hangs up on them, and what is left is asked
to end, then made to. That covers the worker's process group and those of the commands
below it, since a CLI gives a background command a group of its own. A program that
detached itself from the worker is not found. A kill also takes the claim of a spawn
that is still at work, and that spawn then stops.

## The mechanisms that make it reliable

Each of these exists because its absence cost real runs. The issue numbers hold
the evidence.

**A private tmux server.** The user's own tmux and every other agent share the
default socket, and one stray `kill-server` there takes a whole fleet with it.
`adapters/tmux.ts` derives a socket from the state root and passes `-L` on every
call, and every call has a time limit. `test/unit/repo/no-bare-tmux.test.ts` refuses a
tmux call anywhere else. Only a missing server means that a worker is gone. A server
that refuses umbel, or does not answer, is an error, or a prune would take the records
of live workers.

**A worker's environment never travels on a command line** (#93,
[worker-env-93.md](evidence/worker-env-93.md)). `ps` shows arguments to every process of the
user. Spawn loads the environment into a tmux buffer from stdin, and `launch.sh`
reads the buffer, deletes it and clears what the pane inherited. A prompt goes the
same way: stdin, a buffer, the pane. A worker inherits
only the allowlist in `core/worker-env.ts` and the variables its provider names one
by one. A whole prefix such as `CLAUDE_*` would also carry the markers that make a
claude believe it is another claude's child.

**A hook acts only for the worker's own session** (#118, #160). A worker's
environment names its umbel session, so a CLI the worker starts inherits it, and its
end of turn would look like the worker's. The CLI's start event binds its session id
in `events/worker-session`, and later events must carry that id. claude rebinds on
each of its own starts, so `/clear` is followed. codex, gemini and opencode keep the first
binding, so a worker that starts a new session of its own stops reporting.

**A stop is not yet an answer** (#86). claude fires its Stop hook 200 to 400 ms
before it writes the turn's last message. Each provider's `turnEnded` says whether
the transcript holds the end of the turn, and a read near a stop polls until it
does, for up to five seconds. `turnEnded` must answer true for a shape it cannot
judge, or every read would wait out the window.

**A stop is not yet a quiet worktree** (#106). A command the turn left running still
writes files. `wait` and `status` list the commands the CLI started through a shell
in `runningCommands`.

**A worker that needs a person says so.** The notification hook adds a line to
`events/notification`, and wait settles `input`. umbel remembers which notification
it has reported, so a prompt raised before the wait began is still reported, once. It
counts as reported when the wait hands it over. A wait that was called off in the same
moment leaves it for the next one.

**A wait is about one worker, and not about a name.** The session's `createdAt` tells
the worker it began with from the next one of that name. When the record is another's,
or gone, the wait ends `dead` and writes nothing.

**Silence is judged from every source** (#117). `--idle-timeout` settles only when
the pane, the events and the transcript, with claude's subagents, have all been
still, and not while a model request is unanswered.

**A deadline survives a tmux that hangs** (#98). The deadline runs on its own timer
and settles two seconds late at most, with the last screen seen alive.

## Hosts

A worker can run on another machine. A host is a name and a command prefix that
runs another umbel, such as
`docker exec box umbel`. `operations/hosts/verbs.ts` holds every
verb with the local verb's signature and result, and runs each as one bounded
`<prefix> <verb> … --json`. An error on the host comes back as the same error class.
The record of a session on a host is written before the host is asked for the worker,
because an answer can be lost after the work was done. A wait that lost an answer asks
the host for the worker's open question before it waits again.
A face asks `verbsFor(name)` or `spawnOn(host)` and never branches on where the
worker is. Of the operations, only `hosts/` and `run/` know that hosts exist.

## Safety

umbel opens no port and runs as the user. A worker can do what the user can:
`--unattended` turns the CLI's own prompts off, and what keeps that safe is the
caller's disposable worktree and the gate its work leaves through.

`--read-only` is the exception. The worker's CLI runs under a script in its session
directory that hands it to the system's own tool, `sandbox-exec` on a Mac and `bwrap`
on Linux, with an ordered list of what may be written. The last rule that covers a
path decides. `core/confine.ts` holds the rules and both ways to write them down.
The launch wrapper stays outside, so it can record how the worker ended. Spawn runs
the script once on a command that does nothing, and refuses when that fails.

What the project does and does not defend against is in [SECURITY.md](../SECURITY.md).

## Out of scope

Retries, fan-out, budgets and merge policy belong to the caller. So does judging
the work. The YAML face stays small on purpose.
