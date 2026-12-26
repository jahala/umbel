// ---------------------------------------------------------------------------
// Provider abstraction — types.ts
// ---------------------------------------------------------------------------

import type { StartupDialog } from '../startup-dialogs.ts';

export interface ProviderLaunchSpec {
  bin: string; // 'claude' | 'codex' | 'gemini' | absolute path
  args: string[]; // launch flags (model, allowedTools, hook config)
  env: Record<string, string>; // env vars to merge into tmux env (provider-specific)
  // Files to materialize before launch, all under umbel's state directory and
  // shared by its workers, so none is removed when a worker ends. Exactly one of
  // content/symlinkTo/copyFrom per entry:
  //   • { content }   — write the bytes (a provider's hooks).
  //   • { symlinkTo } — symlink path → symlinkTo (share a credential, no copy).
  //   • { copyFrom }  — copy copyFrom → path; ifAbsent skips if path already exists,
  //                     and the copy is skipped silently when copyFrom is missing.
  // Empty for providers with inline-config flags (Claude's --settings).
  files: Array<
    | { path: string; content: string; mode?: number }
    | { path: string; symlinkTo: string }
    | { path: string; copyFrom: string; ifAbsent?: boolean }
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

// What spawn hands a provider to build its launch from.
export interface LaunchOptions {
  cwd: string;
  // cwd with symlinks resolved, the path a CLI keys its directory trust on.
  realCwd: string;
  hooks: HookScripts;
  // umbel's state root, for a provider that keeps its config home there (codex).
  stateDir: string;
  // The user's own CODEX_HOME: the source of the worker's auth and config.
  userCodexHome: string;
  model?: string;
  allowedTools?: string;
  permissionMode?: string;
  // No human is present: suppress every prompt this provider would raise. Each
  // adapter maps it to its own escape; safety is external (a disposable
  // worktree, publishing through a gate), never the prompt.
  unattended?: boolean;
  // Load none of what the person or the project set up for this CLI:
  // instructions, memory, settings, skills, plugins, MCP servers (umbel#210).
  clean?: boolean;
}

// Absolute paths of the scripts umbel installs (adapters/hooks.ts).
export interface HookScripts {
  stopScriptPath: string;
  notifyScriptPath: string;
  bindScriptPath: string;
  statusLineScriptPath: string;
  turnStartScriptPath: string;
  launchScriptPath: string;
  streamScriptPath: string;
}

// ---------------------------------------------------------------------------
// TranscriptReader — what a provider's transcript says
// ---------------------------------------------------------------------------
//
// Every method is PURE and total: it takes the transcript's text and never
// throws on a line it cannot read. Each lives in providers/<name>-transcript.ts.

// A turn the provider refused, or that ended in an error of its own.
export interface TurnFailure {
  // The provider's own words, on one line.
  message: string;
  // When it happened, in ms. Only a provider that fires no stop for such a turn
  // needs it: it tells a failure from one that an earlier prompt met.
  at?: number;
}

export interface TranscriptReader {
  // Extract the final assistant text from the transcript file. Different
  // JSONL/JSON envelopes per provider.
  parseTranscript(content: string): string;

  // Optional: does the transcript already hold the end of the worker's latest
  // turn? PURE and total. The stop hook can fire before the turn's final message
  // is written, so a read taken at the stop waits on this, bounded, before it
  // parses (umbel#86). Answer false only when the transcript proves the turn is
  // still open; an unrecognised shape must answer true, or every read stalls.
  // Omit when the provider's format carries no such marker.
  turnEnded?(content: string): boolean;

  // Optional: how the newest turn failed, or undefined when it did not, or when a
  // later one has started. PURE and total. `wait` settles `provider-error` with
  // it, where a caller would otherwise be told the turn went well, or nothing at
  // all until the deadline. Omit when the format does not record a failure.
  turnFailure?(content: string): TurnFailure | undefined;

  // Optional: how the newest turn was refused because the CLI has no valid sign-in,
  // or undefined when it was not, or when a later one has started. PURE and total.
  // `wait` settles `input` with the reason `sign-in`, since only a person can put
  // it right. For a CLI that opens as usual and says so only then (umbel#204).
  signInRefusal?(content: string): TurnFailure | undefined;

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

  // A normalized digest of tool calls, files touched and errors. PURE and total:
  // malformed input gives an empty or partial manifest.
  extractActions(content: string): ActionManifest;

  // The completed turns, each with its final assistant text, for `diff`. PURE and
  // total: malformed or empty input gives [].
  extractTurns(content: string): Turn[];

  // Optional: the directory beside the transcript where this provider writes
  // its subagents' transcripts. PURE. A subagent can work for minutes while the
  // pane and the main transcript stay still, so wait's idle net counts writes
  // here as activity. Omit for providers without subagent transcripts.
  subagentTranscriptDir?(transcriptPath: string): string;
}

export interface AgentProvider extends TranscriptReader {
  readonly name: string;

  // Can this provider run with no human present? Declared, not inferred, so
  // spawn can refuse at dispatch rather than accept a worker that will wedge on
  // a prompt hours later. Required: a new provider must answer it deliberately.
  readonly supportsUnattended: boolean;

  // Which launch options reach this CLI. spawn refuses any other, rather than
  // drop it without a word.
  readonly supportsAllowedTools: boolean;
  readonly supportsClean: boolean;
  readonly permissionModes: 'any' | readonly string[];

  buildLaunch(opts: LaunchOptions): ProviderLaunchSpec;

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

  // Optional: the caller's environment variables this provider reads as its
  // configuration, as exact names or prefixes written with a trailing `*`. A
  // worker inherits these and nothing else of the caller's (umbel#93). Name
  // configuration only. A vendor prefix such as CLAUDE_ also holds the markers
  // a session of the same CLI sets for its children, and a worker that inherits
  // them is not a session of its own: CLAUDE_CODE_CHILD_SESSION turns claude's
  // transcript off.
  readonly inheritEnv?: readonly string[];

  // Optional: providers whose transcript is NOT an on-disk file (e.g. OpenCode,
  // SQLite-backed) declare the argv to run to export it as text. PURE — returns
  // the command; the operations layer executes it. Such a provider's hooks name
  // no transcript path.
  exportTranscript?(sessionId: string): readonly string[];

  // Optional: pane lines that mean the provider failed the turn and is sitting
  // at its prompt (a 404 model, an overloaded API, an exhausted account). wait's
  // idle net settles 'provider-error' when one shows in the pane's last lines
  // and the pane then stays still; further output is a retry in progress. A
  // provider that refuses the turn fires no stop, only its needs-input
  // notification, so wait also reads these lines for its `input` message
  // (umbel#129). Patterns are matched against one trimmed pane line, so a
  // provider anchors its own error marker rather than a bare phrase a worker's
  // reply can quote. Omit when unknown, and for a provider with turnFailure,
  // whose transcript tells a retry from a turn that failed.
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

  // Optional: the event that says the CLI takes prompts, for one that shows its
  // ready screen before it does. bind.sh writes `worker-session` when the CLI's
  // session begins. Without it readyMatch alone decides.
  readonly readyEvent?: 'worker-session';

  // Optional: milliseconds the pane must stay unchanged, with readyMatch
  // holding and no dialog pending, before spawn declares the worker ready. For
  // TUIs that keep building the screen after the ready line first paints
  // (codex re-renders its banner and can show the trust dialog seconds later).
  // Omit to return as soon as readyMatch holds.
  readonly readySettleMs?: number;

  // Optional: milliseconds to wait between pasting the prompt text and sending
  // the submitting Enter. Codex's TUI drops an Enter that arrives too soon
  // after the paste (the prompt sits in the box unsent); a short delay lets it
  // ingest the text first. Omit for no pause.
  readonly submitDelayMs?: number;

  // Optional: what the input box holds when a typed prompt still sits in it
  // unsent, read from the visible screen; undefined when it holds none of it.
  // send presses Enter again, a bounded number of times, while this answers.
  // Omit when the TUI takes the first Enter reliably. PURE.
  pendingInput?(screen: string, prompt: string): string | undefined;

  // Optional: matches the visible screen while a notice of the CLI's own holds a
  // submitted prompt back, and goes away with Escape, which chooses nothing. send
  // presses it. Its options are the person's settings, so never an Enter.
  readonly noticeMatch?: RegExp;

  // Optional: matches the visible screen while a turn runs. The hook behind
  // turnStartEvent can report long after the turn began on a loaded machine;
  // with the prompt gone from the input box, this is the same proof.
  readonly busyMatch?: RegExp;

  // Optional: matches the visible screen while a dialog of numbered options
  // waits for a key. In such a dialog a digit acts alone, so an Enter after it
  // answers whatever dialog comes next, and an Enter after any other text takes
  // the highlighted option (claude 2.1.358 highlights "1. Yes").
  readonly optionDialog?: RegExp;

  // Optional: a file in the session's events dir that this provider's hook
  // touches when a submitted prompt starts a turn (opencode: session.status
  // busy, umbel#116). send snapshots its mtime before typing and fails, rather
  // than reporting success, when the mtime does not advance. This catches a TUI
  // that took the paste and Enter into something other than its input box.
  readonly turnStartEvent?: 'turn-start';

  // Optional: a one-time global plugin to install alongside stop.sh.
  // The hooks adapter writes it where the provider's CLI loads plugins from.
  readonly globalPlugin?: {
    readonly fileName: string;
    readonly content: string;
    // Run once when the plugin is new, before a worker is: a short command that
    // has the CLI install what a plugin needs.
    settle(bin: string): readonly string[];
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

  // Optional: matches the failure of this CLI, as a worker that starts or as one
  // of its own commands (its model list, its export), when another of its
  // processes holds its local database. It is tried again a few times; any other
  // failure stands (umbel#169, umbel#172). Matched against the error message,
  // which carries what the CLI printed.
  readonly busyStoreMatch?: RegExp;

  // Optional: the transcripts this CLI keeps in a home umbel made for it, which
  // nothing else would ever clear. `umbel prune --transcripts` deletes the old
  // ones by the CLI's own command. Omit where the user's own sessions live too.
  readonly transcriptStore?: {
    dir(stateDir: string): string;
    // The CLI's id for the session a transcript file holds. PURE.
    sessionId(path: string): string | undefined;
    remove(bin: string, sessionId: string): string[];
    env(stateDir: string): Record<string, string>;
  };
}
