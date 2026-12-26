# umbel CLI Reference

`umbel` is a single binary with three entry points: supervisor verbs, the `-p` drop-in mode, and the `mcp` server. All verbs and `-p` flags share zod schemas defined in `src/faces/verbs.ts` — the same schemas drive the MCP tool definitions.

## Usage summary

```
umbel <verb> [flags...]          Supervisor verbs
umbel <verb> --help              That verb's synopsis, flags and exit codes
umbel -p [PROMPT]                Drop-in for claude -p
umbel --help                     Show the global usage
umbel --version                  Show version
```

`umbel <verb> --help` (or `-h`) prints that verb's page and exits 0 without running it: its synopsis, its flags with one line each, and its exit codes where they differ from the global table below. The page and the parser read the same table, `src/faces/verb-help.ts`, so a flag the parser accepts cannot be missing from the help. `test/unit/repo/reference.test.ts` holds this document to it.

## Exit codes

| Code | Meaning |
|------|---------|
| 0 | Success |
| 1 | It failed: the session is dead or unknown, tmux did not start the worker, no turn began, the worker cannot be run unattended or read-only |
| 2 | It was refused as asked: an unknown verb, flag or extra argument, a missing value, a duration that does not parse, an option the provider would ignore, the name of a running worker |
| 69 | Host unreachable — a host's command could not run, did not answer in time, or answered with something that is not umbel's (`HostUnreachableError`). Any verb on a session that runs on a host can return it. |
| 122 | `wait` provider-error — the provider refused the turn, or it ended in an error |
| 123 | `wait` idle — pane, events directory and transcript tree all still for `--idle-timeout`, with no model request in flight |
| 124 | `wait` timeout — hard deadline hit |
| 125 | `wait` dead — the target worker died before completing its turn |
| 126 | `wait` input — worker is blocked waiting for input (permission prompt / elicitation). Also `spawn` refused because the CLI needs a person to sign in: the same class, blocked. |
| 130 | SIGINT — operation aborted by the user |

The mapping lives in `errorExitCode` (`src/faces/output.ts`), `WAIT_EXIT_CODES` (`src/core/wait-reasons.ts`), `SPAWN_EXIT_CODES` (`src/core/spawn-refusals.ts`) and `HOST_UNREACHABLE_EXIT_CODE` (`src/core/errors.ts`).

With `--json`, or `--output-format json` for `-p`, a verb that fails prints one line on stderr instead of `umbel: <message>`: `{"error": "<class>", "message": "..."}`, where `<class>` is the error's name, such as `SessionNotFoundError`. The exit code is the same. This is how umbel reads a failure back from a host: exit code 1 is shared by most error classes, so the name says which one it was. `WAIT_EXIT_CODES` is tested against the runner contract in jahala/plotplot; the wait section says how its pin is updated.

## Lifecycle

A worker's pane is kept after its death. `remain-on-exit` is set on the tmux session, so when the process exits the pane stays, holding its last screen. How the process ended is umbel's own record: the worker is launched through `~/.umbel/hooks/launch.sh`, which writes `~/.umbel/sessions/<name>/events/exit` (`{"exitCode":N}` or `{"signal":"SIGTERM"}`) the moment it ends. `wait` settles `dead` with `exitCode` from that record and the exact final screen from the pane, and writes both to `~/.umbel/sessions/<name>/events/dead`. tmux's own pane status is read only when `events/exit` is absent, such as after a SIGKILL; some tmux builds record none.

`kill` tears down the tmux session, sees the worker's processes end, by force if they are still there after a few seconds, and keeps the directory as a tombstone, so `capture`, `logs`, `actions` and `read` still answer for a worker that is gone; `kill --purge` removes it instead. `umbel prune` is the sweep: it removes the directory and the tmux remains of every dead session, and never touches a live one.

---

## Verbs

Every verb answers `umbel <verb> --help` with its own page. The sections below are the fuller reference.

A verb that works on one session takes its name as the first word, or as `--name NAME`.

**A session in JSON.** `spawn --json` prints it under `session`, and each `status` entry begins with it:

| Field | Holds |
|---|---|
| `name`, `provider`, `cwd`, `createdAt` | What it is, and when it started, in milliseconds since the epoch |
| `model`, `allowedTools`, `permissionMode` | As asked for at the spawn, and absent when they were not |
| `bin` | The binary it runs in place of the provider's own (`UMBEL_CLAUDE_BIN`), absent without one |
| `unattended`, `clean`, `anonymous` | `true` or `false`. An anonymous one was given its name by umbel |
| `repo`, `baseHead` | The repository's main folder and the commit it stood at. `null` outside git |
| `scratch` | The one folder a read-only worker may write in, or `null` |
| `baseUrl` | The custom model endpoint, without its password, or `null` |

### spawn

Create a named tmux session running a provider CLI interactively. The session is registered in `~/.umbel/sessions/<name>/meta.json` and appears in tmux as `umbel-<name>`.

```
umbel spawn [--name NAME] [--cwd PATH] [--provider PROVIDER] [--model MODEL] [--unattended] [--read-only] [--clean] [flags...]
```

**Flags**

| Flag | Default | Description |
|------|---------|-------------|
| `--name NAME` | auto-generated `anon-XXXXXX` | Session name. Must match `^[a-z0-9][a-z0-9-]{0,62}$`. Can also be the first positional argument. The name of a running worker is refused (exit 2); the name of a dead one is free, and its record is replaced. |
| `--cwd PATH` | `$PWD` | Working directory for the provider process. Must exist; spawn exits 2 when it does not. |
| `--provider claude\|codex\|gemini\|opencode\|agy` | `claude` | Which CLI to launch. Unknown values → exit 2 with a message listing valid providers. |
| `--model MODEL` | provider default | Free-form model string passed to the provider. Each provider validates its own model names at launch time; umbel does not restrict the values. For `opencode` and `agy`, umbel checks the model against `opencode models` or `agy models` first, and an unlisted model refuses the spawn (exit 2) before a worker exists. |
| `--allowed-tools TOOLS` | unset | Comma-separated tools the worker may use without a prompt. **Claude only**: any other provider refuses it (exit 2). Also accepted as `--allowedTools`. |
| `--permission-mode MODE` | unset | A specific permission posture. Claude takes any of its modes (`default`, `acceptEdits`, `bypassPermissions`, `plan`), codex takes `bypassPermissions`, and the others refuse it (exit 2). When nobody is watching, use `--unattended`. An explicit mode wins over it. |
| `--unattended` | off | Nobody is there to answer: the provider raises no prompt. It maps to claude `permissions.defaultMode=bypassPermissions`, codex `--dangerously-bypass-approvals-and-sandbox`, gemini `--approval-mode yolo`, opencode `--auto` and agy `--dangerously-skip-permissions`. What keeps such a worker safe is around it: a disposable worktree, and a check on its work before it leaves. |
| `--read-only` | off | The operating system refuses the worker's writes, except in its scratch directory, temporary directories and the places CLIs keep their own state. See [Read-only workers](#read-only-workers). |
| `--clean` | off | Start the worker without your own setup. **Claude only**: any other provider refuses it (exit 2). See [Clean workers](#clean-workers). |
| `--env KEY=VALUE`, `--env KEY` | — | Give the worker a variable (repeatable). `KEY=VALUE` sets it; a bare `KEY` passes umbel's own `$KEY` by name, which keeps a secret's value off every command line. Wins over what the worker inherits (see [Worker environment](#worker-environment)). Not persisted to `meta.json`. |
| `--host HOST` | `local` | Run the worker on a host added with [`umbel host add`](#host). Every later verb follows the session there. A host takes `--env KEY` only; `--env KEY=VALUE` is refused (exit 2), since the value could only reach the host on a command line. |
| `--json` | off | Print `{session}` as one JSON object: the session as `meta.json` records it, on the host it runs on. |

**Output:** `spawned: <name>` on stdout.

Exit 0 means the tmux session exists — `spawn` verifies it before returning, so a worker that never started (no tmux server bootable, e.g. detached under `nohup` with an unwritable socket dir) or that died during startup fails immediately with exit 1 rather than succeeding into the void and surfacing later as a `wait` timeout. Session, provider files, and state are cleaned up on that path.

A CLI with no credentials opens on its sign-in screen and waits there for a person. `spawn` refuses such a worker with exit 126, the code of the wait reason `input`, since a person is needed and a retry meets the same screen. It names the screen's line and cleans up. When the screen shows a reason beside the prompt, gemini's authentication menu does after a failed credential refresh (quota, validation, a retired client), the refusal adds it as `The screen shows: ...`, and the same text reaches `wait`'s `input` message when the prompt appears later. Run the CLI once in a terminal on that machine to sign in, then spawn again. The screens are taken from the installed binaries: claude's first-run setup and login menu, codex's sign-in menu, and gemini's authentication menu. opencode has none.

Before returning, `spawn` waits for the worker to be ready and dismisses the provider's startup dialogs (workspace trust, hook review, update notice) as they appear. Ready means the provider's idle prompt line is on the pane with no dialog pending. For codex the prompt line must also sit below a banner that names its model, since codex paints the prompt line while still loading and can open a dialog after it. For providers that declare a settle window (codex: 1.5 s), the pane must also stay unchanged for that window, because codex keeps redrawing its banner and can raise the trust dialog seconds after the prompt line first appears. A dialog that arrives during the settle is still dismissed. gemini paints its prompt line seconds before it takes a prompt, so for gemini its `SessionStart` hook must have fired too. Dialogs are matched on the visible screen, never on scrollback, so a dialog already answered is not answered again. codex is also started with its working directory trusted, so a directory it has never seen (a new worktree) opens without the trust dialog, and so is gemini.

An opencode worker is launched with `OPENCODE_DISABLE_AUTOUPDATE=1`. opencode's autoupdate check runs after launch and opens a modal that holds the keyboard until it is answered; a prompt sent while it is up lands on the modal and no turn starts (umbel#116).

`--provider` is only valid on `spawn` and `-p`. For `send`, `wait`, `read`, `kill`, `status`, `ls`, `attach`, `capture`, and `logs`, the provider is looked up automatically from `meta.json` — no `--provider` flag is accepted.

#### Read-only workers

`--read-only` is for a worker that judges or plans. It can read everything you can. A write to the repository fails with the system's own error (`Operation not permitted` on a Mac, `Read-only file system` on Linux), whether a file tool, a shell command or a program that command started makes it. The repository means every worktree of it and its git directory, so `git checkout`, `git commit` and `git branch` are refused too.

| The worker may write in | Which is |
|---|---|
| Its scratch directory | `$UMBEL_SCRATCH` in the worker, `scratch` in `spawn --json` and `status --json`. It goes when the session's record goes. |
| Temporary directories | `/tmp`, `/var/tmp`, `$TMPDIR` |
| Where CLIs keep their own state | names in the home directory that begin with a dot, `~/Library`, umbel's state, and any directory `CLAUDE_CONFIG_DIR`, `CODEX_HOME` or an `XDG_*_HOME` variable names |

Everything else is closed, your other projects included. Two things are outside it. A new file directly in the home directory can still be made, because CLIs replace their settings there. And only writes to disk are refused, so the worker can still push a branch or call an API with the credentials it finds.

It works alike for every provider, and it does not turn off permission prompts, so add `--unattended` when nobody is watching. `spawn` refuses (exit 1) when it cannot keep the promise: a directory that holds your home directory, and a system without the tool. A Mac has the tool. Linux needs [bubblewrap](https://github.com/containers/bubblewrap), and Ubuntu 24.04 also has to allow it user namespaces. `umbel -p --name N --read-only` refuses (exit 2) to continue a session that was started without it.

#### Clean workers

A worker is your own CLI, so it starts with what you set up for it: your instructions (`~/.claude/CLAUDE.md`, the project's `CLAUDE.md`), your memory, settings, skills, plugins and MCP servers. That is usually what you want. It is not when you test whether a text works for someone who knows nothing of you.

`--clean` starts claude with none of those, and without its connection to your browser. The worker knows its own system prompt, the tools and skills claude comes with, and what you send it.

A few things still reach it. It keeps your sign-in, and claude tells every signed-in session the account's email address. In a git repository it also gets the branch, the recent commits and the git user's name. And it can open any file in its directory, a `CLAUDE.md` included. So give it an empty directory, or one that holds only what it may see. Settings your organisation manages still apply.

umbel cannot promise this for the other CLIs, so they refuse it. `clean` in `status --json` says how a session was started, and `umbel -p --name N --clean` refuses (exit 2) to continue one that was started without it.

**Examples**

```bash
# Named session, specific model
umbel spawn --name reviewer --cwd ./worktrees/review --model sonnet

# Codex provider
umbel spawn --name fixer --provider codex --cwd ./worktrees/fix --model o4-mini

# Gemini provider
umbel spawn --name analyst --provider gemini --cwd ./worktrees/analysis

# OpenCode provider — free keyless model
umbel spawn --name helper --provider opencode --cwd ./worktrees/help --model opencode/big-pickle

# OpenCode provider — local Ollama model (no API key needed)
umbel spawn --name helper --provider opencode --cwd ./worktrees/help --model ollama/qwen2.5-coder

# OpenCode provider: cloud API model (key passed by name; not subscription-billed)
umbel spawn --name helper --provider opencode --cwd ./worktrees/help --model openrouter/deepseek/deepseek-v4-flash --env OPENROUTER_API_KEY

# An agy (Antigravity CLI) auditor, driven over its stream-json print mode
umbel spawn --name auditor --provider agy --cwd ./worktrees/audit --model gemini-3.1-pro-high --unattended --read-only

# Pass env vars to the worker (repeatable): a value, or a name umbel reads from its own environment
umbel spawn --name fixer --provider codex --env HTTPS_PROXY=http://proxy:8080 --env GH_TOKEN

# Anonymous (auto-killed after one turn via umbel -p)
umbel spawn --cwd /tmp/scratch
```

#### Worker environment

A worker inherits only part of the environment umbel runs in: what any CLI needs to run as its user, and the variables its own provider reads. Everything else stays behind, so a key in the caller's shell reaches no worker unless it is passed.

A program that starts umbel without a login shell, such as a timer or a service, must itself have `HOME`, `PATH` and `USER`. On macOS claude keeps its sign-in in the Keychain and does not find it without `USER`: the worker starts, and refuses its first prompt with `Not logged in · Please run /login`.

| Worker | Inherits |
|---|---|
| every provider | `PATH`, `HOME`, `USER`, `LOGNAME`, `LANG`, `LANGUAGE`, `TZ`, `TMPDIR`, `SSH_AUTH_SOCK`, `LC_*`, `XDG_*`; the proxy variables `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY` and `ALL_PROXY` in either case; the CA bundle variables `SSL_CERT_FILE`, `SSL_CERT_DIR`, `NODE_EXTRA_CA_CERTS`, `REQUESTS_CA_BUNDLE` and `CURL_CA_BUNDLE` |
| claude | `ANTHROPIC_*`, `CLAUDE_CONFIG_DIR`, `CLAUDE_CODE_OAUTH_TOKEN`, `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX`, `CLAUDE_CODE_USE_FOUNDRY` |
| codex | `OPENAI_*` (umbel sets `CODEX_HOME` itself) |
| gemini | `GEMINI_API_KEY`, `GEMINI_MODEL`, `GOOGLE_*` |
| opencode | `OPENCODE_CONFIG`, `OPENCODE_CONFIG_DIR`, `OPENCODE_CONFIG_CONTENT` |

A provider's configuration is named variable by variable. The rest of a vendor's prefix holds the markers a session of that CLI sets for the processes it starts, and a worker launched from inside one must not inherit them.

Pass anything else with `--env` (CLI), `env:` (workflow) or `env` (MCP). Pass a secret by name: `--env OPENROUTER_API_KEY` hands over umbel's own `$OPENROUTER_API_KEY`. Writing the value into the flag (`--env OPENROUTER_API_KEY="$OPENROUTER_API_KEY"`) puts it on umbel's command line, which any local user can read while the command runs. Over MCP and in a workflow the reference is `{"fromEnv": "OPENROUTER_API_KEY"}`.

The environment itself never travels on a command line. umbel loads it into a tmux buffer from stdin; the launch wrapper reads the buffer, deletes it, and starts the worker with exactly that environment.

The keyless opencode models are a free lane, and they are slow: fine for a probe or a smoke check, too slow to sit on the critical path of a gate or an audit. Put gates on a subscription-billed provider and keep the free lane for questions you can afford to wait on.

---

### send

Send a prompt to an existing session. The session must be alive. This dispatches the text and confirms a turn began; it does not wait for the response. Use `umbel wait` after.

```
umbel send [--json] <name> <prompt>
```

**Positionals**

| Position | Description |
|----------|-------------|
| `<name>` | Session name (first positional). |
| `<prompt>` | Prompt text (second positional), or `-` to read it from stdin. Also accepted as `--prompt`. |

**Flags**

| Flag | Default | Description |
|------|---------|-------------|
| `--json` | off | Emit `{"sinceMtime": N}` to stdout: the mtime of `events/stop`, in milliseconds since the epoch, read immediately before the keys were sent. Pass this value to `umbel wait --since N` to tie the wait to this very prompt when send and wait run in separate processes. **`0` is a valid value, not a failure:** `events/stop` does not exist until a worker's first turn ends, so a send to a fresh worker reports 0, meaning "any stop is newer than this baseline". A conductor that spawns a worker per node and sends one prompt will therefore see 0 every time, correctly. After a turn has ended, the next send reports that stop's mtime, a positive number. |

The text reaches the worker through a tmux buffer, never on a command line. A prompt of several lines or over 1000 characters is pasted, and a shorter one arrives as typing.

Two sends to one worker take turns. The second waits up to 30 s for the first to finish, then exits 2.

`send` returns once the worker has taken the prompt. After the submitting Enter it re-reads the pane. For a provider that shows pending input (codex: `[Pasted Content N chars]` in its input box), while that input is still pending after a short grace, `send` presses Enter again, at most three times. If the input is still pending after that, `send` exits 1 with a message naming the session and the pending input line, and types nothing more. The worker is left alive: inspect it with `umbel capture`, then retry or kill it.

Claude and codex can swallow an Enter that arrives together with a large paste while their TUI is still settling. `send` gives both, and gemini, a 750 ms pause between the text and the submitting Enter.

A provider that can lose the paste declares a turn-start signal. opencode's plugin touches `events/turn-start` when `session.status` turns `busy`; claude's `UserPromptSubmit` hook and gemini's `BeforeAgent` hook touch the same file when a submitted prompt begins a turn. `send` snapshots that file before typing and waits up to 10 s for it to advance. If no turn starts, `send` exits 1 naming the session and types nothing more. A slash command (`/clear`, `/compact`) is an instruction to the CLI and starts no turn, so it is not checked. If the worker dies in that window, `send` exits 1 with the worker's exit status instead. The worker is left alive when it is still running. opencode 1.18.18 lost the first prompt this way because its autoupdate modal opened over the TUI and held the keyboard, so opencode workers are launched with `OPENCODE_DISABLE_AUTOUPDATE=1` (umbel#116). Claude Code 2.1.306 could take the pasted text and the Enter as one gulp during startup and leave the whole prompt in the input box unsent (umbel#121). One limit remains. A prompt sent while an opencode worker is already mid-turn starts no new turn, so send to an opencode worker only after `wait` returns; claude's `UserPromptSubmit` fires for a prompt queued onto a running turn.

**Answering a worker.** When `wait` ends with `input`, `send` carries the answer. A permission prompt in claude and gemini is a dialog of numbered options: read them with `umbel capture`, then send the number, as in `umbel send reviewer 1`. Any other text is refused (exit 2) while that dialog is up, because the dialog would ignore it and take the highlighted option. An answer continues the turn that asked, so `wait` again with the same `--since`.

**When a worker has a question.** It asks in its answer, like any other text: `wait` ends with `stop`, `read` gives the question, and `send` replies in your own words. umbel starts claude, opencode and gemini without the tool that opens a question dialog. Such a dialog can hold several questions with several answers each, needs a person at the keys, and opened for `--unattended` workers too.

**Examples**

```bash
umbel send reviewer "Review the diff in review.md and list issues."

# wait waits for the turn the send began
umbel send reviewer "Fix the bug" && umbel wait reviewer

# Multi-line via shell heredoc
umbel send fixer "$(cat <<'EOF'
Apply the fixes listed in fixes.md.
Run the tests when done.
EOF
)"

# A long prompt from a file: Linux takes at most 128 KB in one argument
umbel send reviewer - < review.md
```

---

### wait

Block until a session reaches a condition. Default: wait for the Stop hook to fire (end of turn). Returns exit code 124 on timeout, or 125 if the worker's session dies before the condition is met (e.g. the CLI crashed or exited non-zero).

A `dead` result carries the evidence: `exitCode`, the status the worker's process exited with, and `paneSnapshot`, its last screen. `exitCode` comes from `events/exit`, written by umbel's launch wrapper as the process ends, with tmux's pane status as the fallback when that record is absent. The screen is read from the pane itself, which `remain-on-exit` keeps after the process is gone, so it is exactly what stood there at the death, not a sample taken shortly before it. A worker killed by a signal exits with no status: `exitCode` is absent and `message` names the signal.

```
umbel wait [--json] [--since N] <name> [--until stop|file|pattern] [--file PATH] [--pattern REGEX] [--timeout DURATION] [--idle-timeout DURATION]
```

**Positionals**

| Position | Description |
|----------|-------------|
| `<name>` | Session name. |

**Flags**

| Flag | Default | Description |
|------|---------|-------------|
| `--json` | off | Emit one JSON object to stdout instead of the human-readable stderr output. The exit code is the same as without `--json`. `reason` is always present. `message` comes with `input` (the prompt), `idle` (the still sources), `provider-error` (the error line) and `stop` (a handback that had not landed within 5 s); `inputReason` comes with `input` (`permission`, `idle`, `question`, or `sign-in`); `exitCode` and `paneSnapshot` come with `dead`; `paneSnapshot` comes with `timeout`; `runningCommands` and `usage` come with `stop`. When the provider refused the turn, `message` holds the CLI's own words for it. |
| `--since N` | the open turn | Stop-mtime baseline in milliseconds (the `sinceMtime` value from `umbel send --json`): `wait` resolves only on a stop newer than N, and 0 takes any stop. Without it, `wait` after a `send` waits for that prompt's turn, and with no turn open it resolves at once. Pass it when someone else may prompt the same worker in between. |
| `--until stop\|file\|pattern` | `stop` | Condition kind. |
| `--file PATH` | — | Required with `--until file`, refused without it. Path to watch for existence. |
| `--pattern REGEX` | — | Required with `--until pattern`, refused without it. Regex matched against tmux pane output. |
| `--timeout DURATION` | 30 minutes | Maximum wait time. Format: `5m`, `30s`, `1h`, `500ms`. Exit code 124 on expiry. |
| `--idle-timeout DURATION` | off | Idle net: settle `idle` when nothing the worker touches has moved for this long. Stillness is measured across the pane, the events directory and the transcript tree (for claude, the subagent transcripts too), so a silent pane over a working subagent is not idle. A model request the worker is still waiting on also holds the net: claude writes an `api-request` entry as it sends and the answer as following `assistant` entries, so a slow model with a large context is not read as idle. The hard `--timeout` still bounds a request that never answers. Off by default (a worker may run a long silent tool call). |

umbel remembers which prompt it has told a caller about. A prompt that appeared before the wait began, or between two short waits, still settles `input`, and it does so once.

**Wait condition kinds**

- `stop` — waits for the Stop hook to touch `~/.umbel/sessions/<name>/events/stop` with a newer mtime than the pre-send snapshot. This is the only deterministic end-of-turn signal. Only the session umbel launched counts: once the provider's start event has bound its session id in `events/worker-session`, a stop payload carrying another id is ignored, so a CLI the worker runs (it inherits `UMBEL_STATE` and `UMBEL_SESSION_ID`) cannot end the wait (umbel#118).
- `file` — waits for the given path to exist on disk.
- `pattern` — waits for a line in the tmux pane matching the regex.

The default timeout (30 minutes) is enforced even when `--timeout` is not specified. No wait runs forever.

The deadline holds whatever the pane or tmux does. Every tmux call umbel makes is bounded at 5 seconds. A wait that cannot capture the pane within 2 seconds of its deadline still returns `timeout`, with the last pane seen while the worker was alive and a `message` saying tmux did not answer.

The MCP tool `umbel_wait` takes the same fields as the flags (`until`, `file`, `pattern`, `timeout`, `idleTimeout`, `sinceMtime`), through the same translation.

**Outcomes / exit codes**

`wait` reports *why* it ended so a supervisor can act instead of hanging when a worker needs attention:

| Reason | Exit | Meaning |
|--------|------|---------|
| stop | 0 | Turn completed: `umbel read` the result. When the provider's transcript does not show the turn closed within 5 s of the stop, the result also carries `message`: the worker stopped, but its final message was not in the transcript; read may return an earlier message. A worker whose turn ended with an empty answer (opencode, umbel#167) reports this rather than a handback that is not there. |
| file | 0 | The path given to `--file` appeared on disk. |
| pattern | 0 | A line in the pane matched the `--pattern` regex. |
| provider-error | 122 | The provider refused the turn, or it ended in an error. `message` is the provider's own line, and the pane prints to stderr. claude, codex, opencode and agy each say so in their own way, so it is reported in seconds. For claude, a refusal that a person has to put right is `input` (below). Waiting longer will not help: fail or recast the attempt, or, for a codex usage limit, resume at the time the line names. |
| idle | 123 | Pane, events directory and transcript tree all still for `--idle-timeout`, and no model request in flight. The `message` names each source and how long it has been still, e.g. `idle 1.6s: pane still 1.6s · events still 1.9s · transcript still 1.8s · subagents none`; a source umbel could not locate reads `unresolved`. Pane prints to stderr. |
| timeout | 124 | Hard deadline hit; last pane prints to stderr. |
| dead | 125 | Worker exited before finishing its turn. `exitCode` is the status it exited with, read from `events/exit` (umbel's launch wrapper), with tmux's pane status as the fallback; `paneSnapshot` is its last screen, captured from the dead pane. |
| input | 126 | Worker is **blocked on a prompt** (permission / idle). The prompt text and the pane print to stderr. Answer with [`umbel send`](#send), then `wait` again. A worker on its CLI's sign-in screen, for instance after its credentials expired, is also `input`, with `inputReason: "sign-in"`: only a person signing in on that machine clears it. When that screen shows a cause beside the prompt (gemini's does after a failed credential refresh, with the failure in a row of its menu), `message` carries it too, so the caller reads why authentication failed rather than only that it did. A claude that opened as usual and refused the prompt for want of a sign-in is reported the same way; `message` holds its own words, about a second after the prompt. If claude is signed in there, check that [umbel was started with `USER`](#worker-environment). A claude at its account's usage limit is also `input`, and `message` is its own line, reset time included, as in `You've hit your session limit · resets 4:30pm (Europe/Copenhagen)`. That is not a question: schedule a resume at the reset time instead of retrying now. So is a claude whose account is empty, as in `API Error: 402 Insufficient Balance`. Fail or recast the work; the worker is not asking a question. (Every provider has a precise needs-input hook — Claude `Notification`, Codex `PermissionRequest`, Gemini `ToolPermission`, OpenCode `permission.updated`; `--idle-timeout` is the universal backstop.) |
| aborted | 130 | The wait was interrupted from outside, such as by SIGINT. |

The reasons and codes above are umbel's side of the runner contract, `contracts/runner.md` in jahala/plotplot, the page a conductor classifies a finished wait by. `test/unit/repo/runner-contract.test.ts` holds `WAIT_REASONS` and `WAIT_EXIT_CODES` (`src/core/wait-reasons.ts`) equal to a verbatim copy of the contract's fixture, vendored at `test/fixtures/contracts/runner-reasons.jsonl` and pinned in `test/fixtures/contracts/pins.json` with its repository, file, commit and the date it was read. The test reads that copy offline; the suite never fetches. To move the pin: read the fixture at the new commit with `gh api repos/jahala/plotplot/contents/contracts/fixtures/runner/reasons.jsonl?ref=<sha> --jq .content | base64 -d > test/fixtures/contracts/runner-reasons.jsonl`, update `ref` and `read_on` in `pins.json`, and change this table with `src/core/wait-reasons.ts` in the same commit. Changing the copy changes the seam both umbel and pleach see, so the contract page and its fixture move first.

With `--json` the exit code is the same; the JSON carries the `reason` and `message`.

A `stop` result also carries `runningCommands`, the commands the worker's CLI still has running in its pane at the stop: `[{pid, command}]`, empty when none. A turn can end while a command it started keeps running and writing into the worktree, so a stop is not a promise the worktree is quiet. Only commands the CLI started through a shell count; its own infrastructure (MCP servers it runs, for instance) and the Stop hook itself do not. A command that detaches from the tree, for example under `setsid`, cannot be seen. The listing is read once, at the stop, bounded at 5 seconds. When it cannot be read the field is absent.

A `stop` result also carries `usage`, the token usage of the turn that just ended, when the provider's transcript records it: `inputTokens`, `outputTokens`, `cacheReadTokens`, `cacheWriteTokens`, and `model`. A caller that pays for the turn can record its cost from this result, without parsing the transcript. Every field except `model` is optional, because a provider reports what its format holds. `inputTokens` counts input the provider did not serve from its cache; cache reads and writes stay separate. A turn that took several API answers around tool calls is summed, and a usage record copied onto several transcript entries counts once. The fields are absent when the transcript could not be read, or when the turn recorded no usage.

**Examples**

```bash
# Wait for turn completion (most common)
umbel wait reviewer

# Wait up to 10 minutes
umbel wait reviewer --timeout 10m

# Wait for the agent to produce a file
umbel wait reviewer --until file --file ./worktrees/review/review.md

# Wait for a pattern in pane output
umbel wait reviewer --until pattern --pattern "All tests passed"
```

---

### status

Show the status table for one session, or every live session. Columns: NAME, HOST (`local`, or the host the session runs on), STATUS (`starting`/`busy`/`idle`/`input`/`alive`, or `dead`), RUNNING (commands the worker still has running), REPO (the repository's folder name, `—` when none), WORKSPACE (the worker's branch and what it has done since spawn, one line), MODEL (the spawn's `--model`, else the model the provider reports, else `—`), CWD (truncated to 30 chars), CREATED, LAST activity. CREATED and LAST print local time with the zone's offset, for example `2026-10-22 18:31:09 +0200`; `--json` keeps epoch milliseconds.

```
umbel status [name] [--all] [--repo PATH] [--json]
```

**Positionals**

| Position | Description |
|----------|-------------|
| `<name>` | Optional. Omit to list live sessions. A named session is answered whether it is alive or a tombstone. |

**Flags**

| Flag | Description |
|------|-------------|
| `--all` | List dead sessions too. Off by default: a machine that has spawned workers all day holds hundreds of tombstones, and a fleet listing means live workers. |
| `--repo PATH` | Keep only the sessions of the repository at `PATH`. Any path inside a repository works, including a linked worktree: spawn records the top-level of the repository's main working tree, so every worktree of one repository matches. Sessions spawned before umbel recorded a repository, and sessions outside git, do not match. |
| `--json` | Emit the entries as one JSON array instead of the table — for shell/CI watchers that can't call MCP. With no `<name>` it lists live sessions unless `--all` is given. |

A listing holds the local sessions, then the sessions on each host that this state root spawned there. Every entry carries `host`: `local`, or the host's name.

Each entry adds to the [session's own fields](#verbs): `host`, `alive`, `state`, `needsInput`, `workspace`, and, when there is something to say, `needsInputReason` (`permission` \| `idle` \| `question`), `pendingTool`, `lastActivityAt`, `reportedModel`, `awaitingProviderSince`, `runningCommands`, `quota` and `dead` (`{exitCode, at}`).

`state` is one word for what the worker is doing. `starting` means its `spawn` has not finished. One that stays so was interrupted: the worker may be running with nobody watching it, `send` refuses it, and `umbel kill` ends it. `busy` means a turn is open: the newer of the worker's turn-start and `events/sent` (written by every `send` that opens a turn) is newer than its newest stop. `idle` means no turn is open, including a worker whose only notification is the done-and-idle prompt (`needsInputReason: idle`). `input` means it is waiting on a person: a permission prompt or a question. `dead` means it is gone. A worker umbel has sent no prompt to, on a provider that signals no turn start (codex, gemini, agy), answers `alive`, since busy and idle cannot be told apart yet. The same word drives the table's STATUS column.

`reportedModel` is the model the provider reports for itself, shown in the MODEL column when the spawn named no `--model`: claude's statusline payload, else the newest turn's usage record in the transcript. It is absent when the spawn named a model, or when the provider reports none.

`lastActivityAt` is the newest of the events log (hook fires) and the worker's transcript, so a long turn that fires no hook still shows activity.

`needsInputReason` distinguishes a worker **blocked on a permission prompt** (`permission` — intervene) from one that simply **finished and idled** (`idle` — move on), so a poller never has to scrape the pane. `pendingTool` is best-effort — absent for Claude's main permission prompt, which omits the tool from the hook payload.

`awaitingProviderSince` (claude) is the timestamp of a model request the worker has sent and not yet answered. A slow model leaves the pane, the event log and the transcript still, so this field tells a worker waiting on the provider from one that is wedged. It clears when the answer lands. Absent when nothing is in flight, for a dead worker, and for providers whose transcript cannot say.

`runningCommands` lists `{pid, command}` for each command the worker's CLI still has running in its pane, empty when none, and absent when the process list could not be read. `command` is the executable's name without its arguments, which can carry a token. A worker that started a long command in the background and ended its turn reports it here, so a caller knows the worktree may still be changing. Only commands the CLI started through a shell count; its own infrastructure, such as MCP servers, does not. One `ps` call is made per status, shared by every entry in the listing.

`workspace` says what the worker has done to its cwd. `spawn` records the cwd's HEAD in `meta.json` as `baseHead`, `null` outside git and in a repository with no commit yet. Each status reads the tree against it: `branch` (`null` when HEAD is detached), `head`, `baseHead`, `commits` (`{hash, subject}`, newest first), `changedFiles` and `untrackedFiles` at this moment, and `diffStat` (`files`, `insertions`, `deletions`) for the tracked work since the base, committed work included. `workspace` is `null` outside a git repository, and an unreadable tree answers `null` too, so one bad repository never fails a listing. The table shows the one-line summary: branch, commits since spawn, changed and untracked counts, and insertions/deletions. Object ids are full, not abbreviated, in both faces.

Every git read carries `--no-optional-locks`, and the call set behind one entry is bounded at five seconds. A plain `git status` refreshes and rewrites `.git/index` when a file's stat info is stale, taking `.git/index.lock`; a worker committing at that instant fails with "index.lock exists". The diff stat comes from `git diff-index`, because `git diff` rewrites the index as a side effect even with `--no-optional-locks` set. umbel never writes in a worker's cwd.

A conductor inspecting a worker's tree itself follows the same rule: read with `git --no-optional-locks` (or `GIT_OPTIONAL_LOCKS=0`), and run anything that writes only after the worker stops, or in a copy. One `git status` that takes the lock can break the worker's next commit.

A worker that reaches for a tool not in `--allowedTools` surfaces as `needsInputReason: permission` instead of hanging silently. Avoid it by allowlisting your project's MCP (read-only) tools at spawn — and note that **`Write` does not imply `Edit`** (appending to a file uses `Edit`).

**Examples**

```bash
# Live sessions
umbel status

# Every session, tombstones included
umbel status --all

# Machine-readable, for a fleet watcher
umbel status --json | jq '.[] | select(.needsInputReason == "permission")'

# Only this repository's sessions
umbel status --repo ~/src/umbel

# One session
umbel status reviewer
```

---

When the provider reports subscription rate-limit usage, entries carry a `quota` field (`fiveHourPct`, `sevenDayPct`, `resetsAt`). `resetsAt` is the soonest reported window's reset as an ISO 8601 timestamp, so a reader can tell a current reading from one whose window has already reset. The field set is absent whenever no limit pressure is reported, which is the normal case — claude only sends the figures as a window fills. The numbers come from the provider's structured status payload, not from reading the pane. Checking it before dispatch is what lets a caller re-cast work to another provider rather than lose a turn to a limit dialog.

### ls

List live sessions. Equivalent to `umbel status` with no argument. Output is the same columnar table, REPO and WORKSPACE included. `--all` includes dead sessions (tombstones), which is what a post-mortem reads. `--repo PATH` keeps only the sessions of one repository. `--json` prints the same array `status --json` prints, so a selector reads a field instead of a column.

```
umbel ls [--all] [--repo PATH] [--json]
```

A session's REPO is the folder name of the repository's main working tree, recorded at spawn. Every linked worktree of one repository shows the same value, so a listing tells two conductors' sessions apart. `—` means the worker ran outside git, or was spawned before umbel recorded it.

**Examples**

```bash
umbel ls

# Tombstones too
umbel ls --all

# Only this repository's workers
umbel ls --repo ~/src/umbel

# Names only, for a scripted selector
umbel ls --json | jq -r '.[].name'
```

---

### kill

Kill one or more sessions. Each session's tmux process goes; its state directory stays in `~/.umbel/sessions/` as a tombstone: `events/dead` (how it ended, with the pane read before the session was torn down), the event log and the transcript path, so a post-mortem needs nothing else. `read`, `actions`, `capture` and `status <name>` keep answering from the tombstone. `umbel prune` sweeps tombstones.

```
umbel kill <name>... [--purge] [--dry-run] [--json]
umbel kill --prefix PREFIX [--repo PATH] [--purge] [--dry-run] [--json]
```

**Names and selectors**

Name the sessions, or select live sessions with `--prefix` and/or `--repo`. The two forms cannot be mixed. A session must match every selector given, so `--prefix pl- --repo ~/src/umbel` kills only that repository's `pl-` sessions. A selector reads the same live listing `umbel ls` prints; with no match it kills nothing and says so. A name kills exactly that session, whether it is alive or already a tombstone.

The commands the worker left running end with it, and so does a `spawn` of that name that is still starting. A program that detached itself from the worker, such as a daemon, is not found and runs on.

There is no `--all`: killing every session on a machine is the accident `--prefix` guards against; a fleet cleanup says which fleet.

**Report and exit code**

Each session prints one line: `killed`, `already dead`, `not found`, or `failed` with the reason. One bad name does not stop the others, and neither does a host that does not answer: its sessions are reported `failed` with why. Exit code 0 means every session was killed or was already dead; 1 means some name was not found or some kill failed; 69 means a host did not answer; 2 is a usage error (no names and no selector, or names mixed with a selector). `--json` prints the same report as one array of `{name, outcome, error?}`, with the same exit code.

A name reaches a session on any host; `--purge` there also removes the session's record in `~/.umbel/remote/`. A selector picks local sessions only.

**Positionals**

| Position | Description |
|----------|-------------|
| `<name>...` | One or more session names. |

**Flags**

| Flag | Description |
|------|-------------|
| `--prefix PREFIX` | Kill live sessions whose name starts with `PREFIX`. |
| `--repo PATH` | Keep only the sessions of the repository at `PATH`, using the same resolution as `status --repo`. Combine with `--prefix` to narrow the fleet. |
| `--dry-run` | Print the sessions that would be killed and kill nothing. |
| `--purge` | Remove each selected session's directory too, leaving no record. |

**Examples**

```bash
umbel kill reviewer

# Kill and leave nothing behind
umbel kill reviewer --purge

# See what a fleet cleanup would take, then take it
umbel kill --prefix pl- --dry-run
umbel kill --prefix pl- --repo ~/src/umbel --purge

# Several names in one call
umbel kill a b c
```

---

### prune

Sweep tombstones. Removes the state directory and the tmux remains of every dead session: the pane a dead worker leaves standing, and the directory `kill` keeps. A live session is never removed: liveness is read from the pane, because a session whose worker has exited is still a session. After the sweep, nothing answers for that session: `read`, `actions` and `status <name>` are gone with its directory.

`prune` takes the same selectors as `kill`: one or more names, or `--prefix` and/or `--repo`, and a session must match every selector given. Names and selectors cannot be mixed. A live session a selector matches is reported and left alone. With no selector, every dead session is swept, including the dead sessions this state root spawned on a host (see [host](#host)), and so is every workflow run that is over.

```
umbel prune [<name>... | --prefix PREFIX [--repo PATH]] [--older-than DURATION] [flags...]
umbel prune --transcripts --older-than DURATION [--dry-run]
```

**Flags**

| Flag | Default | Description |
|------|---------|-------------|
| `--prefix PREFIX` | off | Sweep only dead sessions whose name starts with `PREFIX`. |
| `--repo PATH` | off | Sweep only dead sessions of the repository at `PATH`. A worktree path matches its main worktree. |
| `--older-than DURATION` | off | Grace period. Keep any session that died more recently than this, dated from `events/dead` (or, for a worker nobody waited on, from when it was spawned). A workflow run counts from its end. Format: `30s`, `5m`, `1h`, `30d`. Without it, every matching dead session goes. |
| `--transcripts` | off | Also delete the codex transcripts that nothing has written to since `--older-than`, which it requires. It takes no name or selector. |
| `--dry-run` | off | Print the targets and remove nothing. |
| `--json` | off | Print `{removed, kept, live, notFound, runs, transcripts, refused}` as one JSON object, with the same exit code. |

A codex transcript is a whole conversation, and it stays when its session is swept, so `--transcripts` is the only thing that removes one. All codex workers share the codex home in `$UMBEL_STATE/codex-home/`, and `--transcripts` deletes every old session there, whoever started it. One that a session umbel still has a record of leads to is kept. umbel asks codex itself to delete each (`codex delete`), so its databases let go of it too. One codex will not delete is reported as `could not delete ...` with what codex said, and the sweep goes on. Look with `--dry-run` first: it prints the list and its size, and nothing brings a deleted one back.

A name reaches a session on any host, and pruning it removes its record in `~/.umbel/remote/` too, as does a name the host no longer knows. A selector, or a plain sweep, takes local tombstones only.

Prints one `removed <name>` line per swept session (`would remove <name>` with `--dry-run`), a `kept <name> (live)` line for a matched live session, and a `not found <name>` line for a named session umbel holds no record of. The summary is `N removed, M kept`, plus a count of live and not-found names when there are any. Exit code 1 means a named session was not found or a transcript was not deleted; 2 means names and selectors were mixed, or a flag lost its value; 69 means a host did not answer, and its sessions were left as they were.

**Examples**

```bash
# Sweep every dead session
umbel prune

# Keep the last day of post-mortems
umbel prune --older-than 24h

# See which codex transcripts are older than three months, then delete them
umbel prune --transcripts --older-than 90d --dry-run
umbel prune --transcripts --older-than 90d

# Show what one overnight run left behind, then remove it
umbel prune --prefix run-42- --dry-run
umbel prune --prefix run-42-

# One repository's dead sessions, older than an hour
umbel prune --repo ~/src/umbel --older-than 1h
```

---

### attach

Attach your terminal to a running session's tmux pane. Hands control directly to tmux; exit with the normal tmux detach key (`Ctrl-b d`). Workers live on their state root's private tmux socket, so a plain `tmux attach` does not see them; `umbel attach` goes to the right socket, and honours `UMBEL_STATE`. A session on a host is refused (exit 2); watch it with `umbel capture`.

```
umbel attach <name>
```

**Positionals**

| Position | Description |
|----------|-------------|
| `<name>` | Session name. |

**Examples**

```bash
umbel attach reviewer
```

---

### read

Write the worker's latest answer to stdout. It comes from the provider's transcript, at the path the worker's own hook named (`events/transcript-path`), and never from the screen. umbel does not search for a transcript: workers in one directory share a transcript folder, so a guess could return another worker's answer.

```
umbel read [--json] <name>
```

**Positionals**

| Position | Description |
|----------|-------------|
| `<name>` | Session name. |

**Flags**

| Flag | Default | Description |
|------|---------|-------------|
| `--json` | off | Emit one JSON object to stdout instead of the bare text: `{"text": "...", "usage": {...}?}`. `usage` is the same token usage `wait` reports at `stop`, taken from the transcript read the command already performs, and is absent when the provider records none. |

**Notes**

- Before the worker's first turn there is no transcript yet, and the command exits 1.
- A killed (not purged) session still answers: the tombstone keeps the transcript path and the provider's transcript, so this is the call that reads a dead worker's last answer.
- opencode writes one assistant message per step. A step that only calls a tool carries no text, so the newest message can be empty while the turn already said something. The answer is the newest text in the turn that is still open, and the search stops at the last user message, so text from an earlier turn is never returned. `actions` and `diff` apply the same rule: a message with no text is a step, not a turn.
- A read within 5 seconds of a stop waits for the turn's final message, which a CLI can write after it reports the stop, so `usage` covers the turn that just ended, not the one before it.

**Examples**

```bash
umbel read reviewer
umbel read reviewer > review.md
umbel read --json reviewer | jq '.usage'
```

---

### actions

Write a structured digest of what a worker DID this session — tools used (with counts), files read/edited/written, bash commands, errors, and the final message — to stdout. It reads the same transcript as `read`, and it answers in the middle of a turn too. Often the right shape for "what happened?" when you don't need the verbatim response.

Provider coverage: claude and gemini report their tool calls, and gemini a shell command that exited above 0 as an error; codex reports each `CommandExecution` as a bash command, each `FileChange` as an edited file, `McpToolCall`s by `server/tool`, and a failed command or a script-level failure (a patch that did not verify, a thrown script) as an error; opencode and agy read their recorded transcripts.

```
umbel actions [--json] <name>
```

| Flag | Default | Description |
|------|---------|-------------|
| `--json` | off | Emit the raw `ActionManifest` as a single JSON object on stdout (`toolsUsed`, `filesRead/Edited/Written`, `bashCommands`, `errors`, `finalMessage`, `turnCount`) — for code callers like the pleach conductor. Without it, a human/LLM-readable text digest. |

**Positionals**

| Position | Description |
|----------|-------------|
| `<name>` | Session name. |

**Examples**

```bash
umbel actions fixer
```

---

### diff

Write a unified text diff between two turns of a session to stdout. Default: the latest turn vs the one before it. Indices are zero-based; negative indices count from the end (`-1` = latest). Useful in review→fix loops to see only what changed since the previous turn.

```
umbel diff <name> [--from N] [--to N] [--json]
```

**Positionals**

| Position | Description |
|----------|-------------|
| `<name>` | Session name. |

**Flags**

| Flag | Default | Description |
|------|---------|-------------|
| `--from N` | second-to-last turn | Base turn index (negative counts from end). |
| `--to N` | last turn | Target turn index (negative counts from end). |
| `--json` | off | Print `{text}` instead of the bare diff. |

**Examples**

```bash
umbel diff reviewer                # latest vs previous
umbel diff reviewer --from 0 --to 2
```

---

### capture

Write the last N lines of the tmux pane to stdout. Uses `tmux capture-pane`. For human watching only; do not parse this output for agent responses (use `umbel read` instead).

A dead worker's pane outlives its process, so its last screen reads the same as a live one's. Once the session is gone — killed — the screen recorded in `events/dead` is written instead, and a note on stderr says so; stdout carries only the screen either way. The recorded screen has `[REDACTED]` where [a secret](#redact) stood.

```
umbel capture <name> [--lines N] [--json]
```

**Positionals**

| Position | Description |
|----------|-------------|
| `<name>` | Session name. |

**Flags**

| Flag | Default | Description |
|------|---------|-------------|
| `--lines N` | 100 | Number of pane lines to capture. |
| `--json` | off | Print `{text, source}`: `source` is `pane`, or `dead` for the screen recorded at the session's death. |

**Examples**

```bash
umbel capture reviewer
umbel capture reviewer --lines 50
```

---

### logs

Print the session event log (`~/.umbel/sessions/<name>/events/log`). Each hook appends one line, `<nanosecond timestamp> <event>`, where the event is `bind`, `turn-start`, `stop`, `notify`, or `sent` (written by `send` itself when it opens a turn). The lines print as recorded, in order, so the log reads as the worker's timeline. A line written by an older umbel holds only the timestamp and still prints.

```
umbel logs <name> [--follow | --json]
```

**Positionals**

| Position | Description |
|----------|-------------|
| `<name>` | Session name. |

**Flags**

| Flag | Default | Description |
|------|---------|-------------|
| `--follow` / `-f` | false | Poll for new entries and stream them: every 200 ms locally, every 2 s for a session on a host. Interrupted by SIGINT (exit 130). |
| `--json` | off | Print `{text}` once. Cannot be combined with `--follow`. |

**Examples**

```bash
umbel logs reviewer
umbel logs reviewer --follow
```

---

### run

Execute a workflow YAML file. Spawns the workers declared in `workers:`, executes steps in dependency order (parallel where `needs:` permits), captures outputs, and tears down workers on exit.

```
umbel run <file>
```

**Positionals**

| Position | Description |
|----------|-------------|
| `<file>` | Path to workflow YAML file. |

**Output:** `workflow completed: runId=<id>` on success. On failure, the failing step name and reason are written to stderr, and the exit code is the failure's own: a wait's code for a turn that did not finish, 2 for a step refused as asked, 1 otherwise. Ctrl-C ends the workers it started and then the run (exit 130).

The file, status and outputs of each run are kept in `$UMBEL_STATE/workflows/<run-id>/`. Relative paths in the file are read from the file's own directory. The format is in [workflows.md](workflows.md).

A worker may name a host: `host: NAME` beside `cwd:` runs that worker's sessions there. A step on a host takes `assistant_last_message` outputs only: a `file:` output is read on this machine, so it is refused. Its `wait:` may be a stop, a file or a pattern; a combination (`all`, `any`) is refused.

**Examples**

```bash
umbel run review-then-fix.yaml
PR=42 umbel run pr-pipeline.yaml
```

---

### mcp

Start an MCP server on stdio. Tool input schemas come from the same zod definitions as the flags, in `src/faces/verbs.ts`. Every tool costs every connected agent context before anyone speaks, so there are seven, and a test holds them to 900 tokens in all:

| Tool | Verbs behind it |
|---|---|
| `umbel_spawn`, `umbel_send`, `umbel_wait`, `umbel_kill` | the verb of the same name |
| `umbel_status` | `status`, and `ls` when no name is given |
| `umbel_read` | `view`: `answer` (`read`), `actions`, `diff`, `screen` (`capture`), `log` (`logs`) |
| `umbel_help` | reference by topic |

`prune`, `attach`, `run`, `host` and `redact` are commands only.

```
umbel mcp
```

Intended to be launched by an MCP host (e.g., Claude Code itself) as a subprocess. Not for interactive use.

**Examples**

```bash
# Typical invocation from an MCP host config
umbel mcp
```

---

### redact

Take the secrets out of a JSON value. The hook scripts umbel gives a worker's CLI use it before they write anything, and it is there for a script of your own that keeps what a worker said.

```
umbel redact < JSON
```

Reads one JSON value on stdin and prints it with `[REDACTED]` in place of every secret: keys of known providers, private keys, tokens and authorization headers, passwords in URLs and connection strings, values whose name says password, secret, token or API key, and long random strings. Digests, commit ids, UUIDs, paths and references such as `$TOKEN` stay.

Exits 1 and prints nothing on stdout when stdin is not JSON, so a script can leave the text out.

**Examples**

```bash
umbel read --json reviewer | umbel redact > review.json
```

---

### host

Name the hosts a worker can run on. A host is a command prefix that runs another umbel, such as `env UMBEL_STATE=/tmp/box umbel` for a second state root, in a container, or as another user. Each verb on a host is one run of `<prefix> <verb> ... --json`, bounded in time, with each argument passed as given. A prompt goes in on the command's stdin, so the prefix has to pass stdin on: `docker exec -i`, with the `-i`. A prefix that hands its arguments to a shell, as `ssh` does, splits a path or a pattern with spaces apart, so `ssh box umbel` is not a supported host yet; it needs a transport that quotes.

```
umbel host add NAME --command ARGV...
umbel host ls [--json]
umbel host rm NAME [--force]
```

Everything after `--command` is the host's command, kept as given; its own flags are not umbel's. Hosts live in `$UMBEL_STATE/hosts.json`. The name `local` is this machine and cannot be added. `host rm` refuses a host that still holds sessions; remove them first with `kill --purge` or `prune`. An action refuses what it does not take. `host ls --json` prints a list of `{kind, name, command}`, where `kind` is `exec`. For a host that is gone for good, `host rm --force` drops those sessions' records here and leaves the host alone, since it cannot be reached.

`ls` and `status` with no name list every host that answers. A host that does not is named on stderr (with `--json`, as an error line), its sessions are left out, and the exit code is 69; the rest of the listing still prints. Over MCP, the listing's second content item names it.

`spawn --host NAME` starts the worker there and records it in `$UMBEL_STATE/remote/<session>.json`. Every verb that takes a session name (`send`, `wait`, `read`, `actions`, `diff`, `status`, `capture`, `logs`, `kill`, `prune`) reads that record and runs on the host, with the same output and exit code a local session gives. A host's failure comes back as the same error class with the host's message. `ls` and `status` list each host's sessions beside the local ones. A name is used on one host only: a name in use locally is refused for a host, and the other way round (exit 2).

What differs on a host:

- `wait` runs as rounds of at most 50 s on the host, each carrying the caller's `--since`, until the caller's `--timeout`. A round with `--idle-timeout` runs for the idle timeout plus 10 s, so the idle net can settle. A round the host drops costs one round; three in a row end the wait with exit 69. A prompt that appears between two rounds still settles `input`. When the answer that carried it was lost, `message` says to read it with `umbel capture`.
- `--env KEY` passes the name. The host command inherits umbel's environment, so the host resolves `KEY` from there, as a local spawn does; a transport that does not carry the environment leaves the host to its own. `--env KEY=VALUE` is refused for a host.
- `--cwd` is a path on the host.
- A `spawn` whose answer is lost exits 69 and names the session. The worker may be running, and `status` and `kill` reach it by that name.
- `attach` is refused. `kill` and `prune` selectors (`--prefix`, `--repo`) act on local sessions only. A plain `prune` also sweeps the dead sessions this state root spawned on each host, and their records; a record whose host no longer knows the session is removed too. A host that does not answer keeps its sessions, is named on stderr, and the exit code is 69.
- The host's binary override (`UMBEL_CLAUDE_BIN`) is read from the environment the host command inherits.

Exit 69 means the host's command could not run, did not answer in time, or printed something that is not umbel's JSON.

**Examples**

```bash
umbel host add box --command env UMBEL_STATE=/tmp/box umbel
umbel spawn reviewer --host box --cwd ~/src/app
umbel send reviewer "review the last commit"
umbel host ls
```

---

### -p / --print (drop-in mode)

Run a single-turn prompt through the interactive provider CLI, wait for completion, and write the response to stdout. Drop-in replacement for `claude -p` that routes through the subscription-billed interactive TUI.

```
umbel -p [PROMPT] [--name NAME | --resume NAME] [--cwd PATH] [--provider PROVIDER] [flags...]
```

If `PROMPT` is omitted and stdin is not a TTY, the prompt is read from stdin.

**Flags**

| Flag | Default | Description |
|------|---------|-------------|
| `--name NAME` | auto | Continue this session, or start it when it does not exist. It stays alive afterwards. Not with `--resume`. |
| `--resume NAME` | — | Continue this session, which must exist. It stays alive afterwards. |
| `--cwd PATH` | `$PWD` | Working directory. |
| `--provider claude\|codex\|gemini\|opencode\|agy` | `claude` | Which CLI to launch. Unknown values → exit 2 with a message listing valid providers. |
| `--model MODEL` | provider default | Free-form model string passed to the provider. Each provider validates its own model names at launch time. For `opencode` and `agy`, a model the CLI does not list is refused (exit 2) before a worker exists. |
| `--allowed-tools`, `--permission-mode`, `--unattended`, `--read-only`, `--clean`, `--host` | — | As for [`spawn`](#spawn). |
| `--env KEY=VALUE`, `--env KEY` | — | Give the worker a variable (repeatable), as for [`spawn`](#worker-environment). |
| `--output-format text\|json` | `text` | `json` emits `{"text": "...", "sessionName": "..."}`. |
| `--timeout DURATION` | unset (30m default from wait layer) | Maximum wait time. Exit 124 on expiry. |

A session you do not name is removed once it has answered. When the turn fails, its record stays, so `umbel status --all` and `umbel capture` can say why. The exit code is the one `wait` would give. Ctrl-C, or a time limit of the caller's own, ends a worker you did not name too, and then the command (exit 130).

A session that exists answers as it was started. Ask for another `--provider`, `--model`, `--cwd`, `--host`, `--allowed-tools` or `--permission-mode`, or for `--unattended`, `--read-only` or `--clean` when it was started without, and `-p` refuses (exit 2). `--env` is read only when the session starts: umbel keeps no values to compare it with.

**Examples**

```bash
# Basic drop-in
umbel -p "Summarise the changes in the last 5 commits."

# From stdin
git diff HEAD~1 | umbel -p "What broke?"

# Persistent named session, JSON output
umbel -p --name assistant --output-format json "Hello"

# Resume an existing session
umbel -p --resume assistant "Continue from where we left off."

# With tool access
umbel -p --allowed-tools "Read,Bash" "Run the test suite and report failures."
```

---

## Custom model endpoints (Claude provider)

The `claude` provider can target any Anthropic-compatible API — DeepSeek, OpenRouter, a local proxy — by giving the worker its endpoint env. Same Claude Code binary (same hooks, transcript, tools), different model behind it. **Billed per-token by that endpoint, not your Claude subscription.**

Cleanest is **inheritance**: export the vars in the shell (or process) that launches umbel. A claude worker inherits every `ANTHROPIC_*` variable, so no secret appears in any spawn call.

```bash
export ANTHROPIC_BASE_URL=https://api.deepseek.com/anthropic
export ANTHROPIC_AUTH_TOKEN="$DEEPSEEK_API_KEY"
export ANTHROPIC_MODEL='deepseek-v4-pro[1m]'
umbel spawn --provider claude --name ds --cwd ./work
```

Or scope them to one worker. Put the key in umbel's environment for that one command, and the rest in `--env`:

```bash
ANTHROPIC_AUTH_TOKEN="$DEEPSEEK_API_KEY" umbel spawn --provider claude --name ds --cwd ./work \
  --env ANTHROPIC_BASE_URL=https://api.deepseek.com/anthropic \
  --env 'ANTHROPIC_MODEL=deepseek-v4-pro[1m]'
```

Never write the key itself into an `--env` value; see [Worker environment](#worker-environment).

- Use **`ANTHROPIC_AUTH_TOKEN`**, not `ANTHROPIC_API_KEY`. umbel drops an inherited `ANTHROPIC_API_KEY` when a custom `AUTH_TOKEN` is set — it would otherwise shadow the endpoint and wedge the worker on Claude Code's "Detected a custom API key… use this key?" prompt.
- Set **`ANTHROPIC_SMALL_FAST_MODEL`** (and/or `ANTHROPIC_DEFAULT_{OPUS,SONNET,HAIKU}_MODEL`) to an endpoint-valid model, or Claude Code's background/subagent calls 404 against a model the endpoint lacks.
- Over MCP or in a workflow (no shell to expand `$VARS`), pass a secret **by reference** instead of inlining it: `"ANTHROPIC_AUTH_TOKEN": {"fromEnv": "DEEPSEEK_API_KEY"}` — umbel resolves it from its own env, so the literal never lands in the caller's transcript.
- Quote model strings with brackets (`'…[1m]'`) so the shell does not glob them.
- `umbel status` reports each worker's effective `baseUrl` — confirm routing without a `printenv` round-trip.
- Per-worker: a DeepSeek worker and a subscription Claude worker coexist in one pool.

---

## Environment variables

| Variable | Description |
|----------|-------------|
| `UMBEL_STATE` | Override the default state directory (`~/.umbel/`). All session metadata, hook event files, hosts, and workflow run state are stored here. Useful in CI or for isolated test environments. Also determines the tmux socket, so two state roots get two independent sets of workers. Links, `..` and a closing slash in the path make no difference. A host's command does not inherit it; the host names its own. |
| `UMBEL_TMUX_SOCKET` | Override the tmux socket name, which is otherwise derived from the state root. Set it to the same value in two places to deliberately share one set of workers between them. |
| `UMBEL_SESSION_ID` | Set by umbel in every worker's environment to the worker's session name. The hook scripts and the opencode plugin read it to find the session's events directory. A CLI the worker starts inherits it; do not set it yourself. |
| `UMBEL_CLAUDE_BIN` | Override the binary umbel launches for **any** provider, `spawn`, `run` and `-p` alike. The name is historical, from when claude was the only provider. Used by the test suite to inject `test/fixtures/fake-*.sh`. Not intended for production use. |

A test compares this table with the `UMBEL_*` names `src/` reads, both ways, so a variable nothing reads and a read variable nothing documents both fail it.

**`TMUX_TMPDIR`** is tmux's own: the folder its sockets are in. Give every umbel that shares a state root the same one. With another, the workers are on a server that umbel does not see, and read as dead.

**Note on OpenCode config:** umbel installs its plugin in opencode's own plugin directory, `$XDG_CONFIG_HOME/opencode/plugin/opencode-stop.ts` (default `~/.config/opencode/plugin/`), where opencode loads it at launch. One copy serves every umbel state root, and it does nothing outside an umbel worker. umbel never reads or writes the user's `opencode.jsonc`.

**Note on OpenCode billing:** OpenCode has no subscription. Models are local (`ollama/…`, free), free-tier (`opencode/big-pickle`, keyless but limited), or API-billed (`anthropic/…`, `openrouter/…` — your key, your quota). For API-billed opencode models, pass the key by name, as in `--env OPENROUTER_API_KEY`; an opencode worker inherits only its `OPENCODE_CONFIG*` variables on its own. umbel does not manage opencode API keys.
