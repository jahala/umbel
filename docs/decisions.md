# Decisions

Newest last. To change one, add an entry that names the one it replaces.

## D-1 · Drive the interactive CLI, inside tmux, with no daemon (May 2026)

The interactive CLIs are covered by a subscription, and their print modes are billed
per token. tmux keeps a session alive without a process of ours, so there is nothing
to supervise or upgrade in place. The price is that screens have to be read at
startup and when a CLI asks for something.

## D-2 · Completion comes from the CLI's own hook, answers from its transcript (May 2026)

Screens change with every release and wrap text. A hook and a transcript are
interfaces. Everything umbel hands back as an answer comes from the transcript.

## D-3 · codex workers share one CODEX_HOME that umbel manages (13 June 2026)

codex ignores project hooks inside a linked worktree, which is where most workers
run. Evidence: [codex-worktree-hooks.md](evidence/codex-worktree-hooks.md).

## D-4 · Every state root has its own tmux server (20 August 2026)

Three agents lost four runs to something that ended the shared default server.

## D-5 · The reasons a wait ends are a contract with plotplot (September 2026)

pleach decides by them. A new reason lands in the contract first (#84).

## D-6 · A worker inherits a named list of variables, through a tmux buffer (18 September 2026)

Keys were readable in the process list. Evidence:
[worker-env-93.md](evidence/worker-env-93.md).

## D-7 · agy runs in its streaming mode (24 September 2026)

Its screen has no hooks. Its print mode speaks JSON in both directions and keeps a
conversation open (#113).

## D-8 · A host is a command prefix that runs another umbel (December 2026)

A command such as `docker exec box umbel` needs no new protocol and no server. Plain
`ssh` splits an argument at its spaces, so it needs a wrapper that quotes.
Cloud hosts that keep provider keys out of the worker are still a trial, on the
branch `feat/cloud-hosts-secrets`.

## D-9 · Refuse what cannot be done as asked (24 December 2026)

An unknown flag, an extra argument, a misspelt tool field, an option the provider
would ignore, a duration that does not parse and the name of a running worker are
all refused before anything happens. Ignoring them had killed a whole repository's
workers (#181), and a second spawn under a running worker's name ended that worker.

## D-10 · The workflow file uses the wait vocabulary of the CLI (24 December 2026)

A step waits for `stop`, `{file}`, `{pattern}`, `{any}` or `{all}`. The older form
with `$session` is gone. Relative paths are read from the workflow file's own
directory.

## D-11 · umbel does not touch the user's opencode config (24 December 2026)

The plugin moved to opencode's plugin directory in October. The code that cleaned up
the old entries, and the JSONC parser it needed, had nothing left to clean.

## D-12 · The transcript is the one the worker's own hook named (24 December 2026)

Searching by age or directory handed one worker's answer to another. Replaces the
search added for #68: codex and claude both name the file when the session starts, so
reading mid-turn still works.

## D-13 · Seven MCP tools, within 900 tokens (24 December 2026)

Thirteen tools cost every connected agent 2,227 tokens before it did anything. Session
logs on the machine umbel is built on hold 1,524 calls to them: `prune` and `diff` had
none, `logs` one, `actions` three, and `ls` was `status` without a name. The ways to look
at a worker became one tool with a `view`, `ls` went into `status`, and `prune` stays a
command. The shown schemas leave out limits, which the server still enforces in words.

## D-14 · The operating system holds a read-only worker to it (24 December 2026)

An auditor told in its prompt to change nothing switched a branch in the conductor's
own checkout (#92). Each CLI has permission settings of its own, all different, and a
shell command gets round most of them. So the refusal comes from the system, for every
provider alike. It was tried with claude 2.1.358, codex 0.154.0, opencode 1.18.18 and
agy 1.6.4: each finished its turn, with every write to the repository refused.

Reads and the network stay open, which #92 had asked to limit as well. A CLI cannot
work without the network, and a reader that has to ask before it opens a file outside
the worktree stops an unattended audit.

## D-15 · A worker asks its questions in words (25 December 2026)

claude, opencode and gemini each have a tool that opens a dialog of questions. A caller
could not finish a claude dialog with a second question or with several answers, since
`send` presses one key. opencode's fired no event, so the worker looked busy until the
deadline. Both opened unattended. umbel now starts all three without the tool: the
question is the worker's answer, and the reply is a prompt.

Driving the dialogs was the other way. Each CLI draws its own and changes it between
versions, and an agent has no use for options it could be told in a sentence.

## D-16 · umbel stays on the terminal, and off the CLIs' own protocols (25 December 2026)

Several CLIs offer a protocol in which a turn's end and a permission request arrive as
events (#164). codex 0.154.0's `app-server` was driven beside a codex in tmux, with the
same six cases: a plain turn, a usage limit, an unknown model, a permission request, a
command left running, a killed worker. The mark was set first: the protocol had to get
at least one outcome right that tmux got wrong, and none worse.

On the limit and the unknown model umbel was wrong at first, and the answer turned out
to be in the transcript it already read (#196). With that fixed the protocol got nothing
right that tmux did not. For the killed worker tmux named the signal at once, where the
protocol saw only its stream end.

A protocol would also be a second path per provider, and a worker no person could attach
to. Look again when a CLI stops drawing something umbel reads, or drops its hooks.

## D-17 · umbel redacts by itself, held to a shared table (26 December 2026)

What umbel writes of a worker's output must hold no secret (#82). `plotplot redact` does
the job, and calling it was the plan. It would have made a second program something every
umbel install needs, and the contract in jahala/plotplot was amended in November so that
each tool does its own and proves it on the contract's table of cases.

`core/redact.ts` is that. On 26 December it gave the same answer as `plotplot redact`
0.1.0, byte for byte, on 356 texts (17.5 MB of this repository and of real transcripts),
once the one rule newer than that release was set aside. A pattern changes here only with
a row in the shared table.

## D-18 · umbel processes take turns through files, and a kill leaves nothing running (26 December 2026)

Two sends at once reached a worker as one prompt, and a kill could not stop a spawn that
had no worker yet. With no daemon there is nobody to ask, so what only one process may do
is a claim: a file that names the process, taken by a hard link, free again when that
process is gone or ten minutes have passed. A second send waits up to 30 seconds and then
says so.

A kill also ends the commands the worker left in the background. The caller takes the
worktree for quiet once the worker is gone, and a build that goes on writing to it breaks
that. A server that is to outlive its worker has to be started by the caller.
