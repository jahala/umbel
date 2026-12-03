// Embedded help content surfaced via the `umbel_help` MCP tool. Kept here
// (not read from docs/) so the single-binary build self-contains everything,
// no runtime file I/O is needed, and content can be agent-curated (tighter
// than human-facing docs/). Drift against docs/ is sanity-checked by tests.

export const HELP_TOPICS = ['lifecycle', 'workflow', 'providers'] as const;
export type HelpTopic = (typeof HELP_TOPICS)[number];

const LIFECYCLE = `# umbel lifecycle

Verbs are short-lived. Per-session state lives in $UMBEL_STATE/sessions/<name>/ (default ~/.umbel/).

## spawn → send → wait → read → kill

- spawn: starts a tmux session running the provider TUI; returns the session name.
- send: types the prompt via tmux paste-buffer and confirms a turn started (opencode and claude: up to 10s on events/turn-start, error if it never does). Does NOT wait for the turn to finish. Returns { sinceMtime }: the mtime (ms) of events/stop immediately before the prompt was typed. Pass it to umbel_wait for race-free stop detection. 0 is valid: it means no turn has ended yet, so every stop after this send is newer than the baseline.
- wait: blocks until a condition is met. Default: Stop hook fires (end-of-turn).
- read: returns the last assistant message from the session's transcript file. Call AFTER wait.
- kill: tears down one or more sessions and leaves each directory as a tombstone (events/dead, logs, transcript); purge=true removes it. Pass names=[a, b, c], or select live sessions with prefix and/or repo (never both forms). dryRun=true lists the targets and kills nothing. The result reports each session as killed, already dead or not found; one failure does not stop the others. There is no "all": killing every session on a shared machine is the accident this guards against.
- prune: sweeps tombstones (a dead session's directory and tmux remains) and never touches a live session. Same selectors as kill: names=[a, b], or prefix and/or repo. olderThan="24h" spares records younger than that; dryRun=true lists and removes nothing. A live session a selector matches is reported and left alone.
- ls: lists live sessions; each entry's \`host\` says where it runs.

## Hosts

  umbel_spawn { cwd, name, host: "box" } → the worker runs on host "box", a host the user added with \`umbel host add\` (CLI). An unknown host is refused with the list of hosts there are.

Every other tool follows the session to its host and answers as for a local worker. Pass worker variables to a host by name only ({ KEY: { fromEnv: "KEY" } }); a literal value is refused, since it could only travel on a command line. On a cloud host each worker gets its own box, and a secret travels by name: a name the user's Worker holds reaches the box as the placeholder umbel-secret:NAME (KEY may read another held name, { ANTHROPIC_AUTH_TOKEN: { fromEnv: "DEEPSEEK_API_KEY" } }), and a credential the Worker does not hold is refused with the wrangler command that stores it there. A host that cannot be reached is an error naming the host (CLI exit 69). umbel_wait on a host runs in rounds of up to 50s; one dropped round costs only that round.

## Anonymous vs named

  umbel_spawn { cwd } → anonymous (auto-named, kill yourself when done)
  umbel_spawn { cwd, name: "reviewer" } → named, persists across calls

## Typical orchestration

  const { content } = await tools.umbel_spawn({ cwd: "/repo", name: "rev", provider: "claude" });
  const { name } = JSON.parse(content[0].text);
  const sent = await tools.umbel_send({ name, prompt: "Review PR #42" });
  const { sinceMtime } = JSON.parse(sent.content[0].text);
  await tools.umbel_wait({ name, until: "stop", sinceMtime, timeout: "10m" });
  const { content: r } = await tools.umbel_read({ name });
  // r[0].text contains the assistant's response
  await tools.umbel_kill({ names: [name] });

## Wait kinds (umbel_wait \`until\` field)

  until: "stop"     → end-of-turn (default; Stop hook fired)
  until: "file"     → file appears at \`file\` path
  until: "pattern"  → regex matches a line in the tmux pane

## Wait outcomes (the \`reason\` field in the result)

umbel_wait returns { reason, message?, paneSnapshot?, runningCommands?, usage? }. Branch on reason:
  stop   → turn complete; umbel_read the result. \`runningCommands\` lists any command
           the CLI still has running in its pane (a background command the turn left
           behind): a stop is not a promise the worktree is quiet. Empty when none.
           \`usage\` is the finished turn's tokens (inputTokens, outputTokens,
           cacheReadTokens, cacheWriteTokens, model), when the provider reports them;
           absent for a provider or format that records none.
  input  → the worker is BLOCKED on a prompt (a permission ask, or idle). \`message\`
           is the question — answer it with umbel_send ("1", "yes", or a
           clarification), then umbel_wait again. This is the ping: you do NOT hang
           to the timeout when a worker needs you. When the pane shows the
           provider's usage-limit dialog, \`message\` is that dialog line, reset
           time included: it is not a question, so re-queue the work for the reset
           instead of replying. When the provider refused the turn (an exhausted
           account, for instance) \`message\` is the provider's own error line, as
           in "API Error: 402 Insufficient Balance (…)", and a limit line wins if
           both show: fail or recast the work, do not answer.
  idle   → no pane activity for idle_timeout. Pass idle_timeout: "3m" to enable this
           net (off by default — a worker may run a long silent tool call). A model
           request still in flight holds the net, so a slow provider is not idle.
           Inspect paneSnapshot, then re-wait / nudge / kill.
  dead   → the worker exited without finishing. Respawn or fail.
  timeout→ hard deadline hit; paneSnapshot shows the stuck pane.

For poll-style control of a fleet, umbel_status carries needsInput + needsInputReason (permission/idle/question), runningCommands and workspace per worker — the same disambiguation without a blocking wait. workspace is the worker's branch, its commits since spawn, the changed and untracked counts now, and the diff stat since spawn, read from its cwd with no optional locks; null outside git. It also carries awaitingProviderSince (claude) when the worker has a model request out and unanswered: a slow provider, not a wedged worker. Tip: a worker reaching for a tool NOT in allowedTools wedges on a permission prompt (now surfaced as reason permission) — allowlist the project's MCP read-only tools at spawn to avoid it. (Write does not imply Edit.)

## Interrupt discipline

A single expected reason:input can be answered with umbel_send, then umbel_wait again. Repeated input prompts during one turn are usually a permission storm or nested workflow asking for supervision; do not keep approving blindly. Pause, inspect umbel_status/umbel_capture, narrow the prompt or allowedTools, or kill and use a simpler worker/host tool.

Treat reason:dead, "Connection closed", or a vanished tmux session as failure, not completion. Inspect umbel_logs and umbel_capture/status before moving on.

## Critical rule

Pair every umbel_send with a umbel_wait. Sending without waiting causes your next umbel_read to return the previous turn's response, not the current one. The Stop hook is the only deterministic end-of-turn signal — do not infer completion from tmux pane content.

## Reading worker output efficiently

- \`umbel_read\` returns the verbatim final assistant text. Long responses (>~2000 tokens) auto-truncate to head+tail with an elision marker. Override with \`full: true\` to see everything, or \`head\`/\`tail\` (approx token counts) / \`section: "## Heading"\` to control the window. The turn's token usage rides beside the text in \`structuredContent.usage\` when the provider reports it.
- \`umbel_actions\` returns a structured digest (tools used, files touched, errors, final message). The right shape for "what HAPPENED?" — easier to scan than verbatim text and surfaces info umbel_read doesn't (file paths touched, bash commands run, error count). Default reach for orchestration.
- \`umbel_diff\` returns a unified text diff between two turns of a session. Default: latest vs previous. Indispensable in review→fix loops — you see only what's NEW, not the prefix the reviewer keeps repeating.

When orchestrating multiple workers, prefer umbel_actions per worker and only escalate to umbel_read when you need the verbatim text. In iterative loops, use umbel_diff to track the delta between turns.`;

const WORKFLOW = `# umbel workflow YAML

For multi-step, multi-worker pipelines. Schema is validated by WorkflowSpecSchema in src/core/types.ts.

## Top-level shape

  workers:
    <name>:
      cwd: string                   # required; must exist before \`umbel run\`
      provider: claude|codex|gemini|opencode|agy # default: claude
      model: string                 # optional; provider validates at spawn
      allowedTools: string          # optional; comma-separated
      host: string                  # optional; a host added with \`umbel host add\`. On a host:
                                    #   outputs are assistant_last_message only, and wait is
                                    #   stop, file or pattern

  steps:
    - run: <worker-name>            # required
      prompt: string                # required; supports {{ }} substitution
      wait: WaitCondition           # optional; default: any[stop $session, timeout 30m]
      outputs: { key: OutputSpec }  # optional
      needs: [<worker-name>]        # optional; topological ordering

## Wait conditions

  { kind: stop, session: "name" }
  { kind: file, path: "./done.txt" }
  { kind: pattern, session: "name", regex: "All tests passed" }
  { kind: timeout, ms: 600000 }
  { kind: all, conditions: [ ... ] }
  { kind: any, conditions: [ ... ] }

Shorthand: \`wait: { stop: $session }\` expands to \`{ kind: stop, session: <current step's worker> }\`.

## Output capture

  outputs:
    review: file:./worktrees/review/review.md   # read file contents
    summary: assistant_last_message             # read transcript

Captured outputs flow downstream via \`{{ steps.NAME.outputs.KEY }}\`.

## Templating (intentionally minimal — variable substitution only)

  {{ env.X }}                  # env var at \`umbel run\` time
  {{ steps.NAME.outputs.KEY }} # captured output (requires \`needs: [NAME]\`)
  {{ $session }}               # current step's worker name

No expressions, conditionals, or loops. For control flow, wrap umbel in a shell script.

## Parallelism

Steps with no unsatisfied \`needs:\` run concurrently in the same wave. Cycles in \`needs:\` are rejected at parse time.

## Example

  workers:
    reviewer: { cwd: ./worktrees/review, provider: claude, model: sonnet }
    fixer:    { cwd: ./worktrees/fix,    provider: codex,  model: o4-mini }

  steps:
    - run: reviewer
      prompt: "Review PR #{{ env.PR }}. Write findings to review.md."
      outputs: { findings: file:./worktrees/review/review.md }
    - run: fixer
      needs: [reviewer]
      prompt: "Apply these fixes:\\n{{ steps.reviewer.outputs.findings }}"
      wait: { all: [ { stop: $session }, { file: ./worktrees/fix/tests-passed } ] }

Run: \`umbel run pipeline.yaml\`.`;

const PROVIDERS = `# umbel providers

Pluggable interface — same orchestration over five vendor CLIs.

## Subscription billing vs bring-your-own-model

Claude, Codex, and Gemini are subscription-billed (umbel drives their interactive TUI).
OpenCode is NOT subscription-billed — it is: local (ollama/…, free), free-tier (opencode/big-pickle, keyless but limited), or API-billed (your own key for anthropic/… or openrouter/…). OpenCode is the bring-any-model lane, not a cheaper path to cloud models.

## Per-vendor specifics

Claude (\`provider: claude\`)
- Hook config delivered inline via \`--settings '<json>'\` (no file write).
- stopEventName: "Stop". Trust dialog auto-dismissed on first launch in a fresh cwd.
- A UserPromptSubmit hook touches events/turn-start, so send proves the prompt began a turn. send pauses 750 ms between the paste and the Enter, which keeps claude from swallowing the Enter while its startup work settles (umbel#121).
- Flags: --model <name>, --allowedTools "Read,Write,...".
- Custom endpoint: target any Anthropic-compatible API (DeepSeek, OpenRouter, local proxy) by giving the worker ANTHROPIC_BASE_URL + ANTHROPIC_AUTH_TOKEN + ANTHROPIC_MODEL (+ ANTHROPIC_SMALL_FAST_MODEL for background calls) — via inherited env (a claude worker inherits ANTHROPIC_* and CLAUDE_CONFIG_DIR), --env / env:, or {fromEnv} references (resolved from the umbel server's env, so a secret never enters the caller's transcript). Use AUTH_TOKEN not API_KEY: umbel drops an inherited ANTHROPIC_API_KEY when a custom AUTH_TOKEN is set (else it shadows the endpoint and wedges the worker on the "use this key?" prompt). Same hooks/transcript — still Claude Code, a different brain. Billed per-token by that endpoint, NOT a Claude subscription. status reports the effective baseUrl.

Codex (\`provider: codex\`)
- Hook config delivered via hooks.json in an umbel-managed CODEX_HOME ($UMBEL_STATE/codex-home); nothing is written into the worker's cwd.
- stopEventName: "Stop". transcript_path may be null per Codex docs; umbel then finds the worker's rollout under <state>/codex-home/sessions/ by the cwd in its session_meta, so read and actions answer before the first stop (umbel#68).
- The worker's cwd is trusted at launch, so a new worktree opens without codex's trust dialog.

Gemini (\`provider: gemini\`)
- Hook config delivered via <cwd>/.gemini/settings.json.
- stopEventName: "AfterAgent" (not "Stop"). matcher: "*". Timeout in ms (Codex uses seconds).
- Hazard: umbel OVERWRITES any pre-existing <cwd>/.gemini/settings.json.

OpenCode (\`provider: opencode\`)
- Hook delivered via a bundled JS plugin installed ONCE into opencode's global plugin directory ($XDG_CONFIG_HOME/opencode/plugin/opencode-stop.ts, default ~/.config/opencode/plugin/). opencode 1.18.18 loads every plugin file there at launch, so one copy serves every umbel state root. NOT per-cwd, NOT per-session — no worktree mutation. Inert unless UMBEL_SESSION_ID is set.
- Entries an older umbel registered in opencode.jsonc (…/hooks/opencode-stop.ts) are removed on the next spawn. The file is read as JSONC and edited in place: comments and trailing commas are fine, every other byte is preserved, and a file with nothing to remove is not written.
- An unparsable opencode.jsonc refuses the spawn (exit 1) naming file, line and column, and the file is left untouched.
- No JSONL transcript (SQLite only). Output read via \`opencode export <sessionID>\`.
- stopEventName: "session.status" idle (plugin-based). The plugin also touches events/turn-start on session.status busy, so send proves the prompt started a turn.
- Launched with OPENCODE_DISABLE_AUTOUPDATE=1: the autoupdate modal holds the keyboard and used to swallow the first prompt sent after spawn (umbel#116). send still exits non-zero if no turn starts within 10s, so a lost prompt is never reported as sent.
- Model flag: -m provider/model, checked against \`opencode models\` at spawn; an unlisted model refuses the spawn (exit 2) before a worker exists. Examples: opencode/big-pickle (free keyless Zen), ollama/qwen2.5-coder (local), openrouter/deepseek/deepseek-v4-flash (cloud, needs your OPENROUTER_API_KEY).
- An opencode worker inherits only OPENCODE_CONFIG* from umbel's env; pass any other key by reference ({fromEnv}, or --env NAME on the CLI). umbel does not manage keys.

Agy (\`provider: agy\`, the Antigravity CLI)
- Driven over its stream-json print mode, not a TUI: each prompt is one JSON line, agy's stdout is the transcript, and each turn's \`result\` line ends the turn. A read at the stop is final.
- Runs its tools in the worker's cwd (\`--add-dir\`). Unattended maps to \`--dangerously-skip-permissions\`. Without it agy never prompts: a tool it may not use is denied, and actions lists the denial as an error.
- Model flag: --model <id>, checked against \`agy models\` at spawn (e.g. gemini-3.8-flash-high, gemini-3.1-pro-high).
- Inherits none of umbel's env; pass a key by reference (--env GEMINI_API_KEY).

## When to mix providers

- Claude for orchestration/architecture, Codex for code completion in a tight loop, Gemini for analysis or summarization.
- Use an opencode/ollama worker as a free local laborer alongside subscription workers.
- Run the same task against two providers concurrently and have an arbitrator pick the better output.

## Model names

Free-form strings. Each provider validates at spawn time. umbel does not enforce names, except for opencode and agy, where it checks the name against the CLI's own \`models\` list.

  claude: "sonnet", "opus", "haiku"
  codex:  "o4-mini", "gpt-4.1", ...
  gemini: "gemini-2.5-pro", "gemini-2.5-flash", ...
  opencode: "opencode/big-pickle", "ollama/qwen2.5-coder", "anthropic/claude-sonnet-4-5", "openrouter/deepseek/deepseek-v4-flash"
  agy:    "gemini-3.8-flash-high", "gemini-3.1-pro-high", ...`;

const TOPIC_CONTENT: Record<HelpTopic, string> = {
  lifecycle: LIFECYCLE,
  workflow: WORKFLOW,
  providers: PROVIDERS,
};

const INDEX = `umbel_help topics:

  lifecycle  — spawn/send/wait/read/kill verb contracts and typical orchestration
  workflow   — YAML schema for multi-step pipelines (umbel run)
  providers  — per-vendor specifics for claude/codex/gemini/opencode/agy

Call umbel_help with { topic: "<name>" } for a topic. Omit topic for this index.`;

export function helpForTopic(topic?: string): string {
  if (topic === undefined) return INDEX;
  if ((HELP_TOPICS as readonly string[]).includes(topic)) {
    return TOPIC_CONTENT[topic as HelpTopic];
  }
  return `Unknown umbel_help topic: "${topic}". Available: ${HELP_TOPICS.join(', ')}.`;
}
