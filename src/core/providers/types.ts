// ---------------------------------------------------------------------------
// Provider abstraction — types.ts
// ---------------------------------------------------------------------------

import type { StartupDialog } from '../startup-dialogs.ts';

export interface ProviderLaunchSpec {
  bin: string; // 'claude' | 'codex' | 'gemini' | absolute path
  args: string[]; // launch flags (model, allowedTools, hook config)
  env: Record<string, string>; // env vars to merge into tmux env (provider-specific)
  // Files to materialize before launch. Exactly one of content/symlinkTo/copyFrom
  // per entry:
  //   • { content }   — write the bytes (provider config: .gemini/settings.json).
  //   • { symlinkTo } — symlink path → symlinkTo (share a credential, no copy).
  //   • { copyFrom }  — copy copyFrom → path; ifAbsent skips if path already exists,
  //                     and the copy is skipped silently when copyFrom is missing.
  // `shared: true` marks umbel-managed infra OUTSIDE the worker's cwd (e.g. a
  // per-provider CODEX_HOME): NOT recorded in meta.providerFiles and NOT removed on
  // kill (other live workers depend on it). Default (ephemeral) files ARE tracked
  // and cleaned on session kill. Empty for providers with inline-config flags
  // (Claude's --settings).
  files: Array<
    | { path: string; content: string; mode?: number; shared?: boolean }
    | { path: string; symlinkTo: string; shared?: boolean }
    | { path: string; copyFrom: string; ifAbsent?: boolean; shared?: boolean }
  >;
}

// ---------------------------------------------------------------------------
// ActionManifest — structured digest of what a worker DID in a session
// ---------------------------------------------------------------------------
//
// Returned by AgentProvider.extractActions. Normalized across providers so
// the orchestrator gets the same shape whether it's reading from Claude,
// Codex, or Gemini transcripts. Each field is a pure projection of the
// provider's JSONL into a small, agent-consumable summary.
//
// Empty/zero values are valid (e.g. a turn that produced no tool calls
// returns toolsUsed = {}). Implementations MUST NOT throw on malformed
// input — return a partial or empty manifest instead.

export interface ActionManifest {
  // Count of each tool the worker invoked, e.g. { Read: 7, Edit: 3, Bash: 1 }.
  // Keys are the provider's native tool names (Claude uses 'Read'/'Edit'/etc.;
  // Codex/Gemini may use different identifiers — normalized per-provider).
  toolsUsed: Record<string, number>;

  // Absolute or relative file paths the worker read, edited, wrote.
  // Each list is order-of-first-occurrence, deduplicated.
  filesRead: string[];
  filesEdited: string[];
  filesWritten: string[];

  // Bash commands the worker executed, in order. Multi-line commands kept as
  // one string. No deduplication (repetition is meaningful).
  bashCommands: string[];

  // Human-readable error messages extracted from tool_result entries that
  // signal failure (is_error: true for Claude; provider-specific markers for
  // Codex/Gemini). One entry per failed tool call.
  errors: string[];

  // Final assistant text from the most recent completed turn (stop_reason:
  // end_turn for Claude, task_complete event for Codex, AfterAgent boundary
  // for Gemini). Empty string if no completed turn yet.
  finalMessage: string;

  // Number of completed turns observed in the transcript. Zero if no turn
  // has finished.
  turnCount: number;
}

// ---------------------------------------------------------------------------
// Turn — single completed cycle in a session
// ---------------------------------------------------------------------------
//
// Returned by AgentProvider.extractTurns. A turn = everything between one
// user prompt and the assistant's end-of-turn signal. `text` is the final
// assistant text for that turn (matches what parseTranscript would return
// if called against just that turn's slice of the JSONL).
//
// Index is zero-based, in chronological order. Used by operations/diff.ts
// to compute deltas between turns.

export interface Turn {
  index: number;
  text: string;
}

// ---------------------------------------------------------------------------
// Usage — token usage of one provider turn
// ---------------------------------------------------------------------------
//
// Returned by AgentProvider.extractUsage. Every field is optional: a provider
// reports what its transcript holds and omits what it does not. `inputTokens`
// counts input the provider did not serve from its cache, so the number means
// the same thing across providers; cache reads and writes stay separate.
// `model` is the model that answered.

export interface Usage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  model?: string;
}

// ---------------------------------------------------------------------------
// TranscriptSearch — where a provider writes transcripts, and how to tell its
// own file from another worker's
// ---------------------------------------------------------------------------
//
// Declared by providers whose transcript exists before the first lifecycle hook
// names it. The adapter walks `dirs` and reads each candidate's first line;
// the provider stays pure. `belongs` is total: an unreadable line is not a
// match, never a throw. It matches on the worker's own session id, the one its
// start event bound: workers in one cwd share every other field, so anything
// less can hand one worker another's transcript.

export interface TranscriptSearch {
  readonly dirs: readonly string[];
  // Directory levels below each dir that can hold a transcript. 0 = the dirs
  // themselves. Default 0.
  readonly depth?: number;
  readonly prefix?: string;
  readonly suffix?: string;
  // Does the file's first line name this worker's session id?
  belongs(firstLine: string, workerSession: string): boolean;
}

export interface AgentProvider {
  readonly name: string;

  // Can this provider run with no human present? Declared, not inferred, so
  // spawn can refuse at dispatch rather than accept a worker that will wedge on
  // a prompt hours later. Required: a new provider must answer it deliberately.
  readonly supportsUnattended: boolean;

  buildLaunch(opts: {
    sessionId: string; // umbel session name (= tmux session suffix)
    cwd: string;
    // cwd with symlinks resolved, the path a CLI keys its directory trust on.
    realCwd?: string;
    hookScriptPath: string; // absolute path to our stop.sh
    notifyScriptPath?: string; // absolute path to our notify.sh (needs-input hook)
    // absolute path to our bind.sh — the provider's start event records its
    // own session id there once, so a nested CLI's hook cannot fire ours.
    bindScriptPath?: string;
    // absolute path to our statusline.sh — captures the provider's status
    // payload (subscription rate limits) as state instead of pane text.
    statusLineScriptPath?: string;
    // absolute path to our turn-start.sh — claude's UserPromptSubmit hook.
    turnStartScriptPath?: string;
    model?: string;
    allowedTools?: string;
    permissionMode?: string;
    // No human is present: suppress every prompt this provider would raise.
    // Each adapter maps it to its own escape; safety is external (disposable
    // worktree, publish through a gate), never the prompt.
    unattended?: boolean;
    // umbel state root ($UMBEL_STATE). Providers needing an isolated config home
    // derive it from here (codex: <stateDir>/codex-home). Injected by spawn.
    stateDir?: string;
    // codex: the user's real CODEX_HOME — source for the auth.json symlink and
    // config.toml copy. Injected by spawn; falls back to ~/.codex.
    userCodexHome?: string;
  }): ProviderLaunchSpec;

  // Optional: reconcile the fully-assembled worker env immediately before
  // launch. PURE — returns a new env (or the input unchanged); never mutates
  // or throws. Lets a provider resolve mutually-exclusive credential vars:
  // claude drops an inherited ANTHROPIC_API_KEY when a custom ANTHROPIC_AUTH_TOKEN
  // is set, so the worker neither mis-bills nor wedges on the "use this key?"
  // prompt. Omit for providers with no such conflict.
  reconcileEnv?(env: Record<string, string>): Record<string, string>;

  // Which lifecycle event name marks end-of-turn in this provider's hook
  // payload? umbel's stop.sh is generic — it captures transcript_path from
  // whatever payload it gets. This field is informational + tests.
  readonly stopEventName: string; // 'Stop' for Claude/Codex, 'AfterAgent' for Gemini

  // Extract the final assistant text from the transcript file. Different
  // JSONL/JSON envelopes per provider.
  parseTranscript(content: string): string;

  // Optional: the caller's environment variables this provider reads as its
  // configuration, as exact names or prefixes written with a trailing `*`. A
  // worker inherits these and nothing else of the caller's (umbel#93). Name
  // configuration only. A vendor prefix such as CLAUDE_ also holds the markers
  // a session of the same CLI sets for its children, and a worker that inherits
  // them is not a session of its own: CLAUDE_CODE_CHILD_SESSION turns claude's
  // transcript off.
  readonly inheritEnv?: readonly string[];

  // Optional: does the transcript already hold the end of the worker's latest
  // turn? PURE and total. The stop hook can fire before the turn's final message
  // is written, so a read taken at the stop waits on this, bounded, before it
  // parses (umbel#86). Answer false only when the transcript proves the turn is
  // still open; an unrecognised shape must answer true, or every read stalls.
  // Omit when the provider's format carries no such marker.
  turnEnded?(content: string): boolean;

  // Optional: token usage of the newest COMPLETED turn. PURE and total. An open
  // turn, an unreadable transcript, or a format with no usage answers undefined
  // rather than a guess. `wait`'s stop result and `read --json` carry it when
  // present, so a caller that records cost need not parse the transcript again.
  extractUsage?(content: string): Usage | undefined;

  // Optional: the timestamp of a model request this provider has sent and not
  // yet answered, or undefined when none is in flight. PURE and total. While a
  // request is in flight the pane, the events dir and the transcript all stay
  // still, so a worker waiting on a slow model looks exactly like a wedged one.
  // `wait`'s idle net holds instead of settling `idle` while this answers, and
  // status reports it as `awaitingProviderSince` (umbel#117). An unrecognised
  // shape answers undefined, and the hard timeout still bounds a request that
  // never answers. Omit for providers whose format carries no such marker.
  requestInFlight?(content: string): string | undefined;

  // Optional: extract a normalized digest of tool calls, files touched, and
  // errors from the transcript. Returned shape is ActionManifest. Pure —
  // never throws on malformed input; returns an empty/partial manifest.
  // Operations layer (umbel_actions) falls back to a "not implemented for
  // this provider" message when this is undefined.
  extractActions?(content: string): ActionManifest;

  // Optional: split the transcript into completed turns. Each turn carries
  // its final assistant text. Pure — never throws; returns [] for malformed
  // or empty input. Used by operations/diff.ts to compute inter-turn deltas.
  extractTurns?(content: string): Turn[];

  // Optional: providers whose transcript is NOT an on-disk file (e.g. OpenCode,
  // SQLite-backed) declare the argv to run to export it as text. PURE — returns
  // the command; the operations layer executes it. Mutually exclusive with the
  // file-based path (meta.jsonlPath / events/transcript-path).
  exportTranscript?(sessionId: string): readonly string[];

  // Optional: where this provider writes transcripts before a hook names one
  // (codex: <stateDir>/codex-home/sessions/<yyyy>/<mm>/<dd>/rollout-*.jsonl).
  // The operations layer scans it when neither meta.jsonlPath nor the hook's
  // transcript-path is set and the worker's session id is bound, so
  // `actions`/`read` answer mid-turn (umbel#68). PURE. Omit when only a hook
  // can name the transcript.
  transcriptSearch?(opts: { stateDir: string; cwd: string }): TranscriptSearch;

  // Optional: the directory beside the transcript where this provider writes
  // its subagents' transcripts. PURE. A subagent can work for minutes while the
  // pane and the main transcript stay still, so wait's idle net counts writes
  // here as activity. Omit for providers without subagent transcripts.
  subagentTranscriptDir?(transcriptPath: string): string;

  // Optional: pane lines that mean the provider failed the turn and is sitting
  // at its prompt (a 404 model, an overloaded API, an exhausted account). wait's
  // idle net settles 'provider-error' when one shows in the pane's last lines
  // and the pane then stays still; further output is a retry in progress. A
  // provider that refuses the turn fires no stop, only its needs-input
  // notification, so wait also reads these lines for its `input` message
  // (umbel#129). Patterns are matched against one trimmed pane line, so a
  // provider anchors its own error marker rather than a bare phrase a worker's
  // reply can quote. Omit when unknown.
  readonly errorMatch?: readonly RegExp[];

  // Optional: interactive startup dialogs this provider's TUI shows on first
  // launch in a fresh cwd (workspace-trust prompts, hook-review prompts).
  // spawn auto-dismisses them by watching the pane and sending each dialog's
  // keys. Declared in order; later dialogs only appear after earlier ones are
  // dismissed. Omit/empty for providers with no startup dialogs.
  readonly startupDialogs?: readonly StartupDialog[];

  // Optional: the CLI's sign-in screen, as a whole-line pattern (`^…$`, m
  // flag) taken from its installed binary. A CLI with no credentials opens on
  // it and waits for a person, so spawn refuses the worker, and a wait that
  // meets it later settles `input` (umbel#105). Absent for a CLI that has none.
  readonly signInMatch?: RegExp;

  // Optional: the cause the CLI shows beside its sign-in screen, as the pane
  // renders it (a failed credential refresh: quota, validation, a retired
  // client). PURE and total; undefined when the screen names no cause. spawn's
  // refusal and wait's input message carry it, so an authentication failure is
  // not reported as "not signed in" with its cause dropped (umbel#166).
  signInCause?(pane: string): string | undefined;

  // Optional: the CLI's usage-limit dialog, as a whole-line pattern (`^…$`, m
  // flag) taken from the text the binary composes and its panes show. The
  // dialog blocks the worker the same way an input prompt does, so a wait that
  // settles `input` while it is on the pane reports the dialog's own line,
  // reset time included (umbel#75). Absent for a CLI that has none.
  readonly limitMatch?: RegExp;

  // Optional: a marker that the main UI has rendered (past all dialogs). Lets
  // spawn stop polling early when the cwd is already trusted (no dialogs
  // appear) instead of waiting out the full timeout.
  readonly readyMatch?: RegExp;

  // Optional: milliseconds the pane must stay unchanged, with readyMatch
  // holding and no dialog pending, before spawn declares the worker ready. For
  // TUIs that keep building the screen after the ready line first paints
  // (codex re-renders its banner and can show the trust dialog seconds later).
  // Omit to return as soon as readyMatch holds.
  readonly readySettleMs?: number;

  // Optional: milliseconds to wait between pasting the prompt text and sending
  // the submitting Enter. Codex's TUI drops an Enter that arrives too soon
  // after the paste (the prompt sits in the box unsent); a short delay lets it
  // ingest the text first. Claude submits fine with no delay (omit → 0).
  readonly submitDelayMs?: number;

  // Optional: matches the input box while a submitted prompt still sits in it
  // unsent. send re-reads the pane after the submitting Enter and presses
  // Enter again, a bounded number of times, while this still matches. Omit
  // when the TUI takes the first Enter reliably.
  readonly pendingInputMatch?: RegExp;

  // Optional: a file in the session's events dir that this provider's hook
  // touches when a submitted prompt starts a turn (opencode: session.status
  // busy, umbel#116). send snapshots its mtime before typing and fails, rather
  // than reporting success, when the mtime does not advance. This catches a TUI
  // that took the paste and Enter into something other than its input box.
  readonly turnStartEvent?: string;

  // For providers without hook lifecycle (aider): anchor-string fallback.
  // Mutually exclusive with hook-based completion; the operations layer
  // checks this field to choose its wait strategy.
  readonly anchorStrategy?: {
    sentinel: string; // e.g. '<<<UMBEL_DONE_8e2a>>>'
    promptSuffix: string; // appended to user prompts so the model
    // is instructed to emit the sentinel
  };

  // Optional: a one-time global plugin to install alongside stop.sh.
  // Provider declares the file name and content; the hooks adapter writes it
  // to hooksDir and merges its absolute path into the provider's config file.
  // Pure — no I/O here; the adapter owns installation.
  readonly globalPlugin?: {
    readonly fileName: string;
    readonly content: string;
  };

  // Optional: the worker speaks a line protocol on its pane instead of drawing
  // a TUI (agy's print mode, umbel#113). spawn runs it inside the stream
  // wrapper, which records its stdout as the transcript and fires the stop hook
  // on each line starting with turnEndPrefix; send types encodePrompt(prompt)
  // as one line. PURE.
  readonly stream?: {
    encodePrompt(prompt: string): string;
    readonly turnEndPrefix: string;
  };

  // Optional: argv that prints the model ids the binary accepts, one per line.
  // Declared by providers that silently fall back to another model when the
  // requested one is unknown, so spawn can refuse an unlisted --model before
  // a worker exists. `bin` is the binary the launch will use.
  listModels?(bin: string): readonly string[];

  // Optional: matches a model-probe failure worth retrying, because the cause
  // is a momentarily busy local resource rather than an answer about the
  // model. spawn retries a matching failure a bounded number of times with a
  // short backoff; any other failure stands (umbel#169). Matched against the
  // probe's error message, which carries the command and its stderr.
  readonly listModelsRetryMatch?: RegExp;
}
