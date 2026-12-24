# umbel — Architecture v3

> Remote-control interactive agent CLIs (Claude Code, Codex, Gemini) over tmux.
> One binary, three faces, **pluggable providers**.
>
> **Supersedes** the Claude-only v2 design.

## 0. What changed from v2

| v2 | v3 | Why |
|---|---|---|
| Claude Code only | Provider abstraction with `ClaudeProvider`, `CodexProvider`, `GeminiProvider` | Codex and Gemini have near-identical hook lifecycles to Claude; the four points of provider-specific behavior can be cleanly abstracted (see §4) |
| Spawn-time JSONL discovery (`discoverSessionJsonl`) | Lazy resolution: `events/transcript-path` from the Stop payload, else the provider's transcript search | Real claude doesn't write the transcript until first message — discovery at spawn-time is impossible. The hook payload contains `transcript_path` for free. Before the first stop, a worker's transcript is found only by the session id its start event bound (`events/worker-session`): claude's is `<project folder>/<id>.jsonl`, codex's is the rollout whose `session_meta` carries the id (umbel#68). Every session started in one cwd shares a claude project folder and a codex cwd, so the newest file, or the newest with the worker's cwd, can be another worker's; `read` returned one worker's answer for another that way. With no id bound, or a provider whose transcript only a hook names, the read says it cannot find the transcript. |
| Argv parser: short flags consume next non-dash arg | Short flags are ALWAYS boolean | `umbel -p "prompt"` was eating the prompt. Caught by smoke testing; saved by root-cause investigation. |
| spawn passes full process.env to tmux | Inherit only an allowlist: what any CLI needs to run as its user, plus the configuration variables the provider names (`ANTHROPIC_*` and `CLAUDE_CONFIG_DIR` for claude, and so on). Anything else is passed explicitly with `--env`/`env:`, a secret by name. The environment reaches the worker through a tmux buffer the launch wrapper reads and deletes. | A worker that inherited the caller's whole environment received every key in it, and `new-session -e K=V` put each value on tmux's argv for the server's whole life (umbel#93, `docs/worker-env-93.md`). The shell-init vars that race the first send-keys are outside the allowlist. |
| `lastAssistantMessage` walks backward stopping at first non-assistant | Finds last assistant index, then walks back from there | Real claude appends `system`/`last-prompt`/`ai-title`/`permission-mode` metadata AFTER the assistant response. |
| `encodeCwd` literal slash replacement | `realpathSync` before encoding | macOS `/var/folders` resolves to `/private/var/folders`; claude encodes the resolved path. |
| No trust-dialog handling | `dismissStartupDialogs` watches the visible screen and answers each provider's declared `startupDialogs`, matched on the highlighted option | Real claude shows a workspace-trust dialog on first launch in every fresh cwd, and codex shows up to three gates. |

Net: provider-agnostic core, sustained Claude Code support, and provider-shaped scaffolding for Codex and Gemini.

## 1. What it is

`umbel` is a single TypeScript binary (Bun-compiled) that drives interactive agent CLIs running inside tmux sessions, with a pluggable provider interface so the same orchestration works against Claude, Codex, or Gemini.

It exists because Anthropic priced `claude -p` at API rates while leaving the interactive TUI on subscription billing. Same trade-off applies (or will) for other vendors. `umbel` is the *interactive-TUI-as-API* layer.

Three faces, one engine, multiple providers:

| Face | Command | For |
|---|---|---|
| Headless drop-in | `umbel -p [PROMPT]` | swap-in for `claude -p` / `codex -p` / `gemini -p` |
| Supervisor | `umbel spawn --provider {claude,codex,gemini} ...` (also MCP) | agent orchestrating other agents |
| Workflow runner | `umbel run workflow.yaml` (per-worker `provider:`) | declarative multi-agent pipelines, optionally mixed-provider |

## 2. Principles (unchanged from v2)

- **No daemon.** tmux is the daemon. The filesystem is the state store.
- **Side effects at the edge** (S.U.P.E.R.). Pure core, thin I/O adapters, side-effecty faces.
- **Files as IPC.** Hook events are file touches; `fs.watch` is the event bus.
- **Stop hook is the keystone.** Completion detection uses each provider's native lifecycle event.
- **JSONL/JSON as truth.** Agent output is read from the provider's transcript file, never from `capture-pane`.
- **One zod schema per concept** drives argv + MCP tool schemas + YAML validation.
- **Throw at the boundary.** Typed errors thrown in adapters/operations, caught and translated at faces.

## 3. Layered architecture

```
┌──────────────────────────────────────────────────────────────┐
│  faces/      cli  |  mcp  |  workflow  |  -p                 │  ← user surfaces
├──────────────────────────────────────────────────────────────┤
│  operations/  spawn  send  wait  status  kill  resolve-jsonl │  ← composition
│               remote (the verbs over a host)                 │
├──────────────────────────────────────────────────────────────┤
│  adapters/   tmux  fs-state  hooks  fs-watch  jsonl  procs   │  ← I/O wrappers
│              host-exec  host-state                           │
├──────────────────────────────────────────────────────────────┤
│  core/       types  errors  wait  workflow  id  host         │  ← pure
│  core/providers/  types  claude  codex  gemini  index        │  ← NEW: provider abstraction
└──────────────────────────────────────────────────────────────┘
```

`core/providers/` is pure — each provider exports a `buildLaunch`, a `stopEventName`, a `parseTranscript`, and optionally an `anchorStrategy`. No I/O.

## 4. Provider interface

```ts
// src/core/providers/types.ts

export interface ProviderLaunchSpec {
  bin: string;                  // 'claude' | 'codex' | 'gemini' | absolute path
  args: string[];               // launch flags (model, allowedTools, hook config)
  env: Record<string, string>;  // env vars to pass into tmux (provider-specific)
  files: Array<{ path: string; content: string; mode?: number }>;
  //   ↑ ephemeral files to write into the cwd before launch (e.g.
  //   .codex/hooks.json, .gemini/settings.json). Operations layer writes them
  //   and removes them on session kill. Empty for providers that support
  //   inline-config flags (Claude's --settings).
}

export interface AgentProvider {
  name: 'claude' | 'codex' | 'gemini' | 'aider' | string;

  buildLaunch(opts: {
    sessionId: string;          // umbel session name (= tmux session suffix)
    cwd: string;
    hookScriptPath: string;     // absolute path to our stop.sh
    model?: string;
    allowedTools?: string;
  }): ProviderLaunchSpec;

  // Which lifecycle event name marks end-of-turn in this provider's hook
  // payload? umbel's stop.sh is generic — it captures transcript_path from
  // whatever payload it gets. This field is informational + tests.
  stopEventName: string;        // 'Stop' for Claude/Codex, 'AfterAgent' for Gemini

  // Extract the final assistant text from the transcript file. Different
  // JSONL/JSON envelopes per provider.
  parseTranscript(content: string): string;

  // For providers without hook lifecycle (aider): anchor-string fallback.
  // Mutually exclusive with hook-based completion; the operations layer
  // checks this field to choose its wait strategy.
  anchorStrategy?: {
    sentinel: string;           // e.g. '<<<UMBEL_DONE_8e2a>>>'
    promptSuffix: string;       // appended to user prompts so the model
                                // is instructed to emit the sentinel
  };
}
```

The Stop hook script stays generic — it captures `transcript_path` from stdin via `jq` regardless of which provider fired it. It also applies the identity guard below: an event whose `session_id` is not the one bound at startup is not the worker's, so it changes nothing (umbel#118).

A CLI with no hooks but a line protocol declares `stream: { encodePrompt, turnEndPrefix }` instead (AgyProvider, §5). The stream wrapper then plays the hook's part, running the same `stop.sh` at each turn's end line, so `wait` and `read` need no second path. The full contract lives in `src/core/providers/types.ts`; the excerpt above is the original core.

## 5. Per-provider summary

### ClaudeProvider (`src/core/providers/claude.ts`)
- `buildLaunch` → `bin: 'claude', args: ['--settings', JSON, '--model', model]`. No `--session-id`: the CLI picks the transcript filename and the Stop payload reports `transcript_path`. The settings JSON registers `Stop`, `SessionStart` (`bind.sh`) and optionally `Notification`.
- `files: []` — Claude supports inline `--settings`, no scratch files needed
- `stopEventName: 'Stop'`
- `turnStartEvent: 'turn-start'` — the `UserPromptSubmit` hook (`turn-start.sh`) touches it when a submitted prompt begins a turn, so `send` fails instead of reporting a lost prompt as sent. `submitDelayMs: 750` separates the paste from the submitting Enter, because claude can read them as one stream while startup settles (umbel#121)
- `parseTranscript`: walks backward from end of JSONL, finds last assistant index, joins consecutive assistant entries (handles thinking + text blocks; per real-claude trace findings)
- Trust dialog answered through `startupDialogs`, matched on the highlighted option (`❯ No, exit` → Down, Enter), as for every provider
- Custom endpoints: pointing `ANTHROPIC_BASE_URL`/`AUTH_TOKEN`/`MODEL` (via the env passthrough) at any Anthropic-compatible API (DeepSeek, OpenRouter, local) runs that model under Claude Code's harness — the **second** model-agnostic lane alongside OpenCode, API-billed not subscription. Not a new provider: same binary, hooks, transcript.

### CodexProvider (`src/core/providers/codex.ts`)
- `buildLaunch` → declares a global `$CODEX_HOME/hooks.json` (referencing our stop.sh and bind.sh) in an umbel-managed home (`$UMBEL_STATE/codex-home`); a project `<cwd>/.codex/hooks.json` is ignored inside linked git worktrees (see `docs/codex-worktree-hooks.md`). `SessionStart` is the binding event; verified on 0.154.0 that its payload carries the same `session_id` as `Stop`. The TUI fires it when the first turn starts, not at launch, which still precedes any tool call.
- `files: [{ path: '<codexHome>/hooks.json', content, shared: true }, { symlinkTo auth.json }, { copyFrom config.toml }]` — `shared` infra, set up idempotently, NOT recorded in `providerFiles` or cleaned on kill
- `stopEventName: 'Stop'`
- `parseTranscript`: Codex JSONL envelope (`event_msg` items; the turn text is `task_complete.last_agent_message`, an `item_completed` AgentMessage, or `agent_message` in older rollouts)
- No equivalent of `--session-id` for transcript filename — the hook payload's `transcript_path` is the source of truth (may be `null` per Codex docs). It is not the only source: codex creates `<CODEX_HOME>/sessions/<yyyy>/<mm>/<dd>/rollout-*.jsonl` when the first turn starts, before `SessionStart`/`Stop`, and not at all when the hooks-review dialog was declined. The provider declares `transcriptSearch` for that tree; the search matches the session id `SessionStart` bound against `session_meta`'s `id`, because one `CODEX_HOME` holds every worker's rollouts and workers in one cwd differ only by id (umbel#68). A worker whose hooks never ran has no bound id, so its rollout is not searched for.
- `extractActions`: reads `event_msg/item_completed` (`CommandExecution` = command + status + exit code, `FileChange` = per-file add/update/delete, `McpToolCall` = server/tool + error). Older rollouts are read from `response_item` `function_call`/`custom_tool_call` and `event_msg/patch_apply_end`. The normalized items win when present, so a call is never counted twice. Script-level failures (a patch that does not verify, a thrown script) write no item, so `custom_tool_call_output` is checked for `Script failed`, `Script error:` and `apply_patch verification failed`.

### GeminiProvider (`src/core/providers/gemini.ts`)
- `buildLaunch` → writes `<cwd>/.gemini/settings.json` with `AfterAgent` hook
- `files: [{ path: '.gemini/settings.json', content: settingsJsonStr }]`
- `stopEventName: 'AfterAgent'` (Gemini uses different event names)
- `parseTranscript`: Gemini transcript JSONL; the response is the last `gemini` record, with `message_update` records trailing it

### OpenCodeProvider (`src/core/providers/opencode.ts`) — verified against opencode v1.15.12 (2026-05-29)
- `buildLaunch` → `bin: 'opencode', args: ['-m', model], env: { OPENCODE_DISABLE_AUTOUPDATE: '1' }`. The autoupdate check runs after launch and opens a modal that holds the keyboard, so the first prompt lands on it and no turn starts (umbel#116). The model is ANY `provider/model` — free+keyless (`opencode/big-pickle`, `opencode/deepseek-v4-flash-free`), paid (`anthropic/…`, `openrouter/deepseek/…`), or local (`ollama/…`). Paid-model API keys reach the worker via the **inherited env** (the PR1 env passthrough) or `--env KEY=VAL`; custom providers (openrouter/ollama) also need a one-time provider block in the user's own opencode config. The free model is for umbel's $0 smoke only — real use sets `--model`. MUST run in the tmux PTY — headless non-TTY `opencode run` hangs after bootstrap.
- Hook delivery (no shell-hook equivalent): umbel installs a bundled JS plugin ONCE as infrastructure (like `stop.sh`) into opencode's global plugin directory, `$XDG_CONFIG_HOME/opencode/plugin/opencode-stop.ts` (default `~/.config/opencode/plugin/`). VERIFIED on opencode 1.18.18 (2026-10-22): it scans `{plugin,plugins}/*.{ts,js}` under its global config dir at launch, so one file serves every umbel state root and nothing per root is registered (umbel#124). The file is rewritten on every spawn, so a newer umbel replaces an older copy. `opencode.jsonc` is no longer edited except to remove the entries an older umbel added (`…/hooks/opencode-stop.ts`): it is read as JSONC, comments and trailing commas survive, every other byte is preserved, and a file with nothing to remove is not written. VERIFIED: opencode honors `XDG_CONFIG_HOME` and MERGES global+project config, so the user's project model-config still loads. The plugin no-ops unless `UMBEL_SESSION_ID` is set → inert in normal use. Its first event binds `properties.sessionID` to `events/worker-session`; every later write (turn-start, session-id, stop, notification) happens only for that id, so an opencode the worker started, which inherited `UMBEL_*`, cannot fire the worker's stop (umbel#118). On `session.status {type:"busy"}` it touches `events/turn-start` (the prompt started a turn); on `session.status {type:"idle"}` it touches `events/stop` + writes the sessionID to `events/session-id`. NOT per-cwd / NOT per-session → no worktree mutation, no kill-restore, crash-safe, reversible. Tests isolate via `XDG_CONFIG_HOME` so the real `~/.config` is never touched.
- **No JSONL transcript** (SQLite-only). Read path: run `opencode export <sessionID>`; `parseTranscript`/`extractActions`/`extractTurns` parse that JSON (`info` + `messages[]` + `parts[]`). The one architectural extension vs codex/gemini: the provider declares the command via a PURE `exportTranscript(sid)` method; the operations layer execs it (side effect at the edge).
- `stopEventName: 'session.status'` (informational; wait keys off `events/stop` mtime). `session.status idle` is the turn end, but it also fires when a turn ends with an empty answer, so `turnEnded` judges the export: the newest message must be the assistant's, completed, not stopped for a tool, with no tool part still running, and carrying text; `readTranscriptAtStop` holds the stop until then and `wait` says in `message` when the window closed first (umbel#167). `turnStartEvent: 'turn-start'`: send snapshots its mtime before typing and exits 1 if no turn starts within 10 s, so a prompt dropped by a modal is never reported as sent. `startupDialogs: []`; `readyMatch: /Ask anything\.\.\.|Build · /`. Spike-verified end-to-end: plugin loads from cwd config, `session.status idle` reaches the plugin, `opencode/big-pickle` completes a turn keyless in a tmux PTY.

### AgyProvider (`src/core/providers/agy.ts`), verified against the Antigravity CLI 1.2.10 (2026-09-24)

agy is the one provider umbel drives over a line protocol instead of a TUI (umbel#113). Its interactive screen has no hooks, and its print mode speaks NDJSON both ways and keeps a conversation open across turns. So the worker still lives in a tmux pane, but the pane runs agy in print mode inside a stream wrapper.

- Launch: `agy --input-format stream-json --output-format stream-json --add-dir <realpath of cwd> -p=`, plus `--dangerously-skip-permissions` when unattended and `--model <id>`. Without `--add-dir` agy runs its tools in its own scratch directory (`~/.gemini/antigravity-cli/scratch`), not in the worker's cwd. `-p` takes an argument, and an empty one (`-p=`) leaves the prompts to stdin.
- Input: one line per turn, `{"event":"user","message":{"role":"user","content":"<prompt>"}}`. The provider's `stream.encodePrompt` builds it, and `send` types it into the pane as usual. The wrapper sets the pane's tty non-canonical and without echo. A canonical tty on macOS caps a line at 1024 bytes, and the paste arrives whole without it (5055 bytes tested).
- Output: agy's stdout is the transcript. The wrapper (`hooks/stream.sh`, `STREAM_WRAPPER_SCRIPT`) appends each line to `sessions/<name>/transcript.jsonl` and echoes it to the pane for watching. On each line that starts with the provider's `stream.turnEndPrefix` (`{"event":"result"`), it runs `stop.sh` with that path as `transcript_path`. The stop fires after the turn's result is on disk, so a read at the stop is final and the race of umbel#86 cannot happen. Every other part of the lifecycle (`wait`, `read`, `events/transcript-path`, the exit record) is unchanged.
- Events: `init` at startup (the ready signal), `step_update` per step (`user_input`, `agent_response` with `text_delta`, `tool` with `tool_name` and `tool_info.parameters`, state `ACTIVE`, `DONE` or `ERROR`), and one `result` per turn (`status`, `response`, `usage`, `denied_actions`).
- Permissions: print mode never prompts. A tool that needs a permission it lacks is denied, and the turn ends with `denied_actions` in its result. So a worker never blocks on a permission, and `actions` lists each denial as an error. agy's reply to such a turn is often empty, so `read` and `-p` return nothing: spawn an agy worker `--unattended`, or check `actions` for denials.
- Sign-in: `Authentication required. Please visit the URL to log in:` on stderr, then agy waits for a pasted code. It is `signInMatch`; spawn refuses the worker with exit 126.
- Models: `agy models` prints `<id>\t<label>`; spawn checks `--model` against the ids.
- Environment: agy's own variables include host-session markers (`ANTIGRAVITY_CONVERSATION_ID`, `ANTIGRAVITY_CSRF_TOKEN`), so it inherits none. `GEMINI_API_KEY` is passed with `--env` by name when wanted.
- Billing: print mode is agy's only headless mode. Whether it bills like the interactive app is not verified.

### AiderProvider (deferred — backlog)
- Hookless. Uses `anchorStrategy`.
- Operations layer polls `capturePane` for the sentinel.

## 6. Stop hook (provider-agnostic)

Generic across Claude, Codex and Gemini because all three include `transcript_path` and `session_id` in their lifecycle payloads. The identity guard first: a nested CLI inherits `UMBEL_STATE` and `UMBEL_SESSION_ID`, so only the session bound at startup may act (umbel#118).

```bash
#!/usr/bin/env bash
set -euo pipefail
state="${UMBEL_STATE:?}/sessions/${UMBEL_SESSION_ID:?}"
mkdir -p "$state/events"
payload=$(cat || true)
event_session=$(printf '%s' "$payload" | jq -r '.session_id // empty')
bound_session=$(cat "$state/events/worker-session" 2>/dev/null || true)
if [ -n "$bound_session" ] && [ -n "$event_session" ] && [ "$event_session" != "$bound_session" ]; then
  exit 0
fi
if command -v jq >/dev/null 2>&1; then
  printf '%s' "$payload" | jq -r '.transcript_path // empty' > "$state/events/transcript-path" 2>/dev/null || true
fi
touch "$state/events/stop"
printf '%s stop\n' "$(date +%s%N)" >> "$state/events/log"
```

`bind.sh` (`BIND_HOOK_SCRIPT`, also global) runs from each provider's start event (`SessionStart` for claude and codex, the first plugin event for opencode). It writes `session_id` to `events/worker-session` only when the file does not exist, so the binding is the session umbel launched, never a later one. Claude fires it at launch; codex's TUI fires it when the first turn starts; opencode's plugin binds its first event. `notify.sh` applies the same guard. Every hook appends `<nanosecond timestamp> <event>` to `events/log` (`bind`, `turn-start`, `stop`, `notify`, and `sent` from `send` itself), the timeline `umbel logs` prints; a line written by an older umbel holds only the timestamp and still prints. With nothing bound, or an event whose id cannot be read, hooks behave as they did before the binding existed, so a missing `jq` never silences a worker. Gemini has no start-event binding yet (it cannot be run on this account), so its hooks stay ungated: a known gap. Claude's `SessionStart` runs `bind.sh rebind`, which replaces the id: a claude the worker starts has no umbel settings, so every claude start event is the worker's own, and `/clear` gives it a new id. codex and opencode bind first-writer-wins, so a codex or opencode worker that starts a new session of its own (`/new`) stops reporting stops; respawn it instead.

## 7. Session lifecycle

Identical to v2 (`booting → ready → busy → ready → dead`). The provider is just a parameter at spawn time and is recorded in `meta.json` so subsequent calls (`send`, `read`, etc.) know which transcript parser to use.

## 8. User-facing surface

### CLI

```bash
umbel spawn --name reviewer --provider claude --model sonnet
umbel spawn --name fixer    --provider codex  --model o4-mini
umbel spawn --name docs     --provider gemini --model gemini-2.5-pro

umbel -p --provider codex "summarize this PR"
```

Default provider: `claude` (backward compat with v2).

### Workflow YAML

```yaml
workers:
  reviewer:
    provider: claude     # default if omitted
    cwd: ./worktrees/review
    model: sonnet
  fixer:
    provider: codex
    cwd: ./worktrees/fix
    model: o4-mini

steps:
  - run: reviewer
    prompt: "Review PR #{{ env.PR }}"
    outputs:
      review: assistant_last_message
  - run: fixer
    needs: [reviewer]
    prompt: "Apply: {{ steps.reviewer.outputs.review }}"
```

### MCP

`umbel_spawn` tool gains `provider`, `env` and `host` fields. Same MCP server, same engine.

### Worker environment

A spawned worker inherits only part of the umbel process's environment: an
allowlist of what any CLI needs to run as its user (paths, locale, `XDG_*`,
proxies, CA bundles, `SSH_AUTH_SOCK`) and the prefixes its own provider reads
(`inheritEnv`, listed in `docs/cli-reference.md`). A provider names its
configuration one variable at a time, because the rest of a vendor prefix holds
the markers a host session of the same CLI sets for its children, and an
inherited `CLAUDE_CODE_CHILD_SESSION` turns claude's transcript off. Everything
else stays behind,
including the shell-init variables that race the first send-keys. Add
per-worker vars with `--env KEY=VALUE` or `--env KEY` (by name, for a secret),
the MCP `umbel_spawn` `env` object, or a worker `env:` map in YAML, where a value
may be `{fromEnv: NAME}`. Overrides are spawn-time only and **never persisted to
`meta.json`** (no secrets on disk).

The environment never travels on a command line: spawn loads it into a tmux
buffer from stdin, and the `launch.sh` wrapper reads it, deletes it and starts
the worker with exactly that environment (umbel#93, `docs/worker-env-93.md`).

Caveats: (1) GUI MCP hosts (e.g. Conductor) start `umbel mcp` with a resolved
shell env, but a var exported *after* startup needs a server restart to appear;
for host-independent injection set it in the MCP server's `env` config block.
(2) A provider-prefixed key in umbel's environment, such as `ANTHROPIC_API_KEY`,
still reaches that provider's workers and can flip it from subscription to API
billing, so don't export keys you don't want used.

## 9. State on disk (additions to v2)

```
~/.umbel/
├─ sessions/<name>/
│  ├─ meta.json                    # Session struct — NEW field: provider
│  ├─ provider-files/              # NEW: provider-written files to clean up on kill
│  │  └─ <provider>.<filename>     # e.g. codex.hooks-json, gemini.settings-json
│  └─ events/
│     ├─ stop                      # touch'd by stop.sh
│     ├─ transcript-path           # NEW in v2.1: written from hook payload
│     ├─ worker-session            # NEW (umbel#118): the session id bound at startup
│     └─ log
├─ hooks/stop.sh
├─ hosts.json                      # hosts a caller added: {kind: exec, name, command}
├─ remote/<name>.json              # a session on a host: {host, session}
└─ workflows/<run-id>/
```

`provider-files/` records what we wrote where, so kill can clean up. A session on a host keeps its `sessions/<name>/` on that host; this state root holds only its `remote/` record, which `kill --purge` and `prune` remove with it.

## 10. Session meta.json schema

```ts
interface Session {
  name: SessionName;
  cwd: string;
  provider: string;              // NEW: 'claude' | 'codex' | 'gemini' | ...
  model?: string;                // NEW: provider-agnostic; model names differ per provider
  anonymous: boolean;
  createdAt: number;
  jsonlPath: string | null;      // null at spawn-time; a cache, outranked by the newest events/transcript-path (umbel#141)
  repo: string | null;           // top-level of the MAIN worktree, so every linked worktree agrees (umbel#65)
  baseHead: string | null;       // the cwd's HEAD at spawn; status measures the worker's work against it (umbel#153)
  providerFiles?: Array<{        // NEW: files written by provider, for cleanup
    absPath: string;
  }>;
}
```

`model` is now `string | undefined` (not the Claude-only enum) because Codex and Gemini have different model names.

## 11. The "no hooks" hard problem

For Aider (and any future hookless CLI), `anchorStrategy` provides a workable but inferior path:

```ts
anchorStrategy: {
  sentinel: '<<<UMBEL_DONE_8e2a>>>',
  promptSuffix: '\n\nWhen finished, emit exactly this string on its own line: <<<UMBEL_DONE_8e2a>>>',
},
```

Operations layer:
1. Adds `promptSuffix` to every prompt sent
2. Polls `capturePane` every 500ms looking for the sentinel
3. Sentinel found → mark turn complete
4. Reads response from pane content between previous and current sentinel

Cost: ~30-60 extra tokens per prompt, ~500ms detection latency. Reliability depends on the model honoring the instruction over long conversations.

Deferred to v4 — focus v3 on the three hook-based providers first.

## 12. Migration from v2

Existing umbel users (Claude only) keep working because:
1. `provider: claude` is the default everywhere
2. Existing `Session` shape gains optional fields; old `meta.json` parses fine
3. CLI verbs accept `--provider` as a new optional flag

No breaking changes.

## 13. Implementation order (this milestone)

Strict bottom-up. Each step gates on its tests passing.

1. **`src/core/providers/types.ts`** — `AgentProvider`, `ProviderLaunchSpec` interfaces. Pure types.
2. **`src/core/providers/claude.ts`** — `ClaudeProvider` implementation. Refactor of current spawn/hooks/jsonl-parse logic into provider methods. Existing tests must continue to pass with no behavior change.
3. **`src/core/providers/index.ts`** — registry: `{ claude: ClaudeProvider, codex: ..., gemini: ... }`. Default `claude`.
4. **Refactor `operations/spawn.ts`** — call `provider.buildLaunch` instead of inline claude args. Write `provider.files` into `provider-files/`, record absolute paths in meta.
5. **`operations/kill.ts`** — read meta.providerFiles, unlink them on kill.
6. **CLI/workflow/MCP**: thread `--provider` through.
7. **`test/fixtures/fake-codex.sh`** + **`test/fixtures/fake-gemini.sh`** — fixtures for integration testing.
8. **`src/core/providers/codex.ts`** + integration tests against fake-codex.
9. **`src/core/providers/gemini.ts`** + integration tests against fake-gemini.
10. **Smoke tests**: `test/smoke/codex-*.smoke.ts` + `test/smoke/gemini-*.smoke.ts`. Auto-skip if binary missing.
11. **Audit C**: race conditions, cleanup paths, error handling for the new surface.
12. **Docs**: README pitch update, cli-reference `--provider` flag, workflows `provider:` field, findings.md per-provider quirks.

## 14. Open questions (verify during implementation)

1. **Codex `--config-dir` flag**: does Codex support overriding the hook config directory via a CLI flag? Would eliminate the file-write-and-cleanup path. (TBD during fake-codex research.)
2. **Codex transcript_path nullability** (answered, umbel#68): the payload may be `null`, and before the first turn there is no payload at all. `transcriptSearch` finds the rollout under `<CODEX_HOME>/sessions` whether or not a hook ever fires.
3. **Gemini inline-config flag**: any way to pass settings without a file on disk?
4. **Per-provider `--session-id` equivalents**: Codex and Gemini transcript filenames. Are they controllable?
5. **Model enum vs string**: should `meta.model` be a free-form string (current proposal) or a discriminated union per provider? Free-form is simpler; provider-validated is stricter.

These get answered when we build each provider.

## 15. What v3 does NOT do

- No distributed sessions: one worker runs on one host, and the caller still owns the graph. A worker can run on a host other than this machine: `spawn --host NAME` runs it on an exec host (a command prefix that runs another umbel), and every verb follows the session there with the same results and exit codes (`operations/remote.ts`, `docs/cli-reference.md#host`). A cloud host is planned as the next variant of the same seam. `attach` stays local, and a prefix that re-splits its arguments through a shell (ssh) is not a host yet.
- No web UI; `umbel status` / `umbel logs` are the UI
- No automatic worktree management
- No keystone retry/circuit-breaker primitives
- No automatic provider detection — user picks
- No cross-provider conversation forking (you can't take a Claude conversation and continue it in Codex)
- Aider/anchor-string strategy is deferred to v4

## 16. The pricing context (unchanged from v2)

Each major vendor priced their non-interactive (`-p`-style) mode at API rates while leaving interactive on subscription. This is the underlying reason umbel exists. The trade-offs documented in `docs/tos.md` still apply per-provider — running automated workflows against a subscription is the gray zone; doing it commercially at scale is not defensible.

This is, plainly, a tool for solo developers parallelizing their own work. Multi-CLI doesn't change that — it just expands which subscription you're using.
