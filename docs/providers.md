# Providers

What each agent CLI does, as observed on its installed binary, and what umbel does
about it. Read the section of a CLI before you change its code, and re-check it
when the CLI's version moves.

A provider is two files in `src/core/providers/`:

- `<name>.ts` holds how it is launched and what its screens look like.
- `<name>-transcript.ts` reads its transcript.

Both answer the contract in `types.ts`, which documents every member. To add a CLI,
write the two files, add them to `registry.ts` and to `ProviderNameSchema`, write a
fake under `test/fixtures/`, and record a real transcript to test against.

| | claude | codex | gemini | opencode | agy |
|---|---|---|---|---|---|
| Hooks arrive by | `--settings` JSON | `hooks.json` in a shared `CODEX_HOME` | a settings file in umbel's state | a plugin file | none: its output is streamed |
| End of turn | `Stop`, or `StopFailure` for a refused one | `Stop` | `AfterAgent` | `session.status` idle | a `result` line |
| Start of turn reported | yes | no | yes | yes | no |
| Needs a person | `PermissionRequest`, `Notification` | `PermissionRequest` | `Notification` | `permission.updated` | never asks |
| Session bound by | `SessionStart` | `SessionStart` | `SessionStart` | its first event | nothing to bind |
| Transcript | JSONL file | JSONL rollout | JSONL file | `opencode export` | its own output |
| `--unattended` | `bypassPermissions` | `--dangerously-bypass-approvals-and-sandbox` | `--approval-mode yolo` | `--auto` | `--dangerously-skip-permissions` |
| `--permission-mode` | any mode | `bypassPermissions` | refused | refused | refused |
| `--allowed-tools` | yes | refused | refused | refused | refused |
| `--read-only` | yes | yes | yes | yes | yes |
| `--clean` | yes | refused | refused | refused | refused |
| Last checked | 2.1.358 | 0.154.0 | 0.46.0, with a scripted model | 1.18.18 | 1.6.4 |

## Rules for every screen pattern

- Match a startup dialog on its **highlighted option**, never on its title. The
  right keys depend on where the cursor is, and codex keeps an answered dialog on
  the screen while it works.
- Match on the visible screen, never on scrollback. An answered dialog stays there.
- A sign-in pattern covers the **whole line**. A worker's own output can
  quote the same words in a diff.
- Never press a key on a sign-in screen. Every option starts a sign-in.
- Take the text from the installed binary and keep it as a fixture.

## claude

- **Flags umbel does not use.** `--bare` skips hooks. `--tmux` and `--worktree` hand
  tmux to claude. `--session-id` is not needed, because the hook names the transcript.
- **Ready to be typed at.** The sign is the input box: a rule, a row that starts with
  `❯`, a rule. What is in the box varies. A home with no history gets no
  `Try "…"` there, and a sign that needed it cost every spawn its full 30 seconds.
- **Trust dialog.** No permission flag covers it, and it defaults to "No, exit",
  which ends the worker. Answering the dialog is the only defence.
- **Swallowed Enter.** At 700 characters, 3 of 10 sends lost the submitting Enter
  right after launch, and none did with a 750 ms pause (#121).
- **A notice over the first prompt.** claude can open news of its own as a prompt goes
  in ("Autocompact now defaults to 400k tokens"), and holds the prompt until it closes.
  All of them end with `Sends when this closes: …` and `esc to close`. `send` presses
  Escape, which chooses nothing. Enter would change the person's settings (#206).
  Recorded from 2.1.358, which shows each notice only a few times. Its answer to Escape
  is taken from its own words, not yet seen.
- **`stop_reason` proves little.** claude copies the whole message's `stop_reason`
  and usage onto the entry of every block. A turn has ended when its last assistant
  entry is text, from a message that did not stop for a tool, with no user entry
  after it.
- **Copies in the transcript.** `api-request-blob` entries repeat messages with their
  roles. They are never read as messages (#78).
- **`PermissionRequest` says what is asked.** It carries the tool and its input as the
  dialog opens. The `permission_prompt` notification comes six seconds later, says
  neither, and is dropped as a repeat.
- **`AskUserQuestion` is denied.** Its dialog holds up to four questions, some with
  several answers, and it opens under `bypassPermissions` too. Without it claude asks
  in its answer.
- **A refused turn** fires `StopFailure` in place of `Stop`, within a second of claude
  giving up, with an `error` name and the words claude shows (#207). `wait` branches on
  the name:

  | `error` | `wait` says | Seen on 2.1.358 |
  |---|---|---|
  | `authentication_failed`, `oauth_org_not_allowed`, `cloud_credential_error` | `input`, `sign-in` | the first |
  | `billing_error`, `account_on_hold` | `input` | no |
  | `rate_limit`, "You've hit your limit · resets 7:35pm" | `input` | yes |
  | `rate_limit`, "API Error: Request rejected (429)" | `provider-error` | yes |
  | `unknown`, "API Error: 402 …" (an empty account at another endpoint) | `input` | yes |
  | any other: `server_error`, `model_not_found`, `unknown`, … | `provider-error` | those three |

  Two things look like it and are not. A subagent's refusal fires the same hook, with an
  `agent_id`, and the main turn goes on. And claude writes an `isApiErrorMessage` entry
  to its transcript for an error it recovers from too, so that entry ends no turn.
- **After a usage limit claude goes on by itself.** 2.1.358 says "set to continue
  automatically at 7:35pm" and starts the turn again then, if the worker still runs.
- **Not signed in.** With `HOME` but no credentials claude opens on its first-run
  setup, and spawn refuses it. With an account it cannot reach, as on macOS without
  `USER`, it opens as usual and refuses the first prompt. That is a
  refused turn like the others (#204).
- **A clean worker.** `--setting-sources ''` leaves out the user, project and local
  settings, with the `CLAUDE.md` files, rules, skills, agents, commands and plugins that
  come with them. `--strict-mcp-config` leaves out the MCP servers,
  `autoMemoryEnabled: false` the memory, and `--no-chrome` the person's browser, which
  `claudeInChromeDefaultEnabled` in `~/.claude.json` would connect. Seen by planting a
  marker in each place in an empty home and reading what claude sent to a local model:
  every marker without the flags, none with them. `test/smoke/claude/clean.smoke.ts`
  repeats it. A signed-in worker still gets the account's email address, and in a
  repository the git state with the git user's name. No switch for the address was found.
- **Old conversations.** About ten minutes after a first prompt claude deletes
  conversations older than `cleanupPeriodDays`, 30 when no setting names it. A clean
  worker does not read the person's own number. In empty homes with one old conversation
  each, plain claude deleted it, and claude with `--setting-sources ''` kept it and logged
  `Skipping retention cleanup`. That guard is claude's own, so umbel also sets the
  number to 36,500 for a clean worker. The clean-up then runs, and kept it too.
- **Other endpoints** (DeepSeek, OpenRouter, a local proxy) are an environment
  setting, not a provider: `ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN` and
  `ANTHROPIC_MODEL`. An inherited `ANTHROPIC_API_KEY` is dropped when a token is
  set, because claude would stop to ask which one to use.

## codex

- **Hooks in a project folder are ignored** inside a linked git worktree
  ([codex-worktree-hooks.md](evidence/codex-worktree-hooks.md)). umbel keeps one `CODEX_HOME`
  for all its workers: `auth.json` is a link to the user's, `config.toml` is copied
  once, `hooks.json` is umbel's.
- **"Hooks need review"** appears whenever umbel's `hooks.json` changed. Its options
  are numbered when every hook is new and not when only some changed. A relative key
  sent twice there once confirmed "Continue without trusting", and no codex worker
  reported a stop.
- **Directory trust** is given at launch as
  `-c 'projects={"<resolved path>"={trust_level="trusted"}}'`. The dotted form is
  ignored (#112). The dialog's second option is "No, quit", which looks like a
  worker that died at startup.
- **"Update now"** runs `npm install -g`. It must never be confirmed.
- **`SessionStart` fires with the first turn**, not at launch. It still comes before
  any tool call.
- **The rollout format changes.** 0.154.0 stopped writing `agent_message` (#97).
  Tool calls are recorded twice, so the normalized `item_completed` entries win over
  `response_item`. A patch that fails to verify writes no item at all.

- **A turn its provider refused fires no hook**: a usage limit, a model the account
  may not use. The rollout ends in a `task_complete` with an `error`, and `wait` reads
  it there, so it settles `provider-error` in seconds with codex's own line. An error
  on the screen proves nothing, because codex shows one for each try it repeats.
- **Two that start together can break each other.** codex brings its database up to
  date as it starts, and on a new `CODEX_HOME`, or after an update, the second one
  meets work half done. It says the database "appears to be damaged" and exits with
  status 1. The next start succeeds, so `spawn` starts that worker again, up to four
  times.

## gemini

- **How it was checked.** Google's service refuses the account umbel is built with, so
  the real CLI was run against a local server that plays the model:
  `GEMINI_API_KEY=none` and `GOOGLE_GEMINI_BASE_URL` pointing at it. That covers the
  CLI, its screens, hooks and transcript. A turn answered by Google's own service, and
  its sign-in, have not been seen.
- **Hooks in a project's `.gemini/settings.json` do not run** on 0.46.0.
  `GEMINI_CLI_SYSTEM_DEFAULTS_PATH` names a settings file it reads before all others,
  and hooks there do. umbel keeps that file in its own state, so the user's and the
  project's settings stay as they are and still apply.
- **The input box shows before gemini takes prompts.** One typed in between is lost.
  `SessionStart` fires when it does, so spawn waits for that hook.
- **It outlives a hangup**, which is all tmux gives it when its session is killed.
  `kill` therefore sees the worker's process group to its end.
- **`ask_user` is left out** of its tools, so a question comes in the answer.
- **The folder is trusted with `--skip-trust`.** The trust dialog restarts the CLI.
- **The session file is a log of edits.** A message is written again under the same `id`
  as it grows, `$set.messages` replaces them all, and `$rewindTo` drops the tail. A
  reply's `content` is a string, and its tools are in `toolCalls`.
- **A failed shell command has status `success`.** The exit code is in its output text.
- **A turn the API refused** ends with an `error` record, and `AfterAgent` still fires.
  `wait` settles `provider-error` with the API's own sentence. A 429 is retried for
  minutes first, and the worker looks busy meanwhile.
- The sign-in menu also opens when a credential refresh fails. The failure is a row
  of that menu, and umbel reports it (#166).
- Timeouts in its hook config are in milliseconds. codex counts seconds.

## opencode

- **One plugin file** in `$XDG_CONFIG_HOME/opencode/plugin/` serves every umbel, and
  does nothing when umbel did not start the CLI. umbel never reads or writes
  `opencode.jsonc`.
- **A new plugin is slow once.** opencode downloads what a plugin needs on its next
  start. The full-screen app takes a minute over that and loses what is typed, so umbel
  runs `opencode models` first, which takes seconds.
- **`opencode models` leaves a lock behind** on the config folder
  (`$XDG_STATE_HOME/opencode/locks`) when the plugin's packages are not there yet, and
  the next start waits 60 seconds for it. So the plugin goes in before the first call,
  and stays when the model is then refused.
- **The autoupdate check** opens a window over the input box seconds after launch and
  swallows the first prompt, so umbel turns it off (#116).
- **An unknown `--model` falls back silently** to another provider, which could cost
  money. Spawn checks it against `opencode models` first (#53).
- **Its question dialog fires no event umbel sees**, and `--auto` does not answer it:
  the worker was busy until the deadline. `OPENCODE_PERMISSION` denies the tool, beside
  whatever the caller put there.
- **Idle can mean an empty answer.** `turnEnded` checks the export for text (#167).
- **It goes idle after a refused turn too.** The reply in the export then holds an
  `error`, and `wait` settles `provider-error` with its message.
- Its database can be locked by another opencode. Only that failure is tried again
  (#169, #172).
- `opencode run` hangs without a terminal, so umbel uses the TUI.

## agy

- **It runs in print mode**, one JSON object per line both ways, inside
  `hooks/stream.sh`. The wrapper keeps its output as the transcript and runs
  `stop.sh` at each `result` line, so a stop always finds the answer on disk. The
  transcript is umbel's own file, so it is redacted, and `read` gives the answer
  without its secrets. The pieces an answer comes in (`text_delta`) are left out: a
  secret can be cut in two between them, and the `result` has the whole answer.
- The wrapper takes the terminal out of line mode, because macOS cuts a line at
  1,024 bytes.
- **`--add-dir <cwd>` is required.** Without it, tools run in agy's own scratch
  folder.
- **It never asks.** A tool it may not use is denied, and `actions` lists the denial
  as an error. Its reply to such a turn is often empty, so run it `--unattended` or
  check `actions`.
- **A turn that ends in an error still writes a `result`**, with status `ERROR`. `wait`
  settles `provider-error` with its text.
- It inherits none of the caller's variables. They include markers of a host session.
