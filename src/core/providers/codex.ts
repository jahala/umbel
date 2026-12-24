import { join } from 'node:path';
import { pendingInputLine } from '../pending-input.ts';
import { codexTranscript } from './codex-transcript.ts';
import type { AgentProvider, ProviderLaunchSpec } from './types.ts';

const codexHomeIn = (stateDir: string): string => join(stateDir, 'codex-home');

export const CodexProvider: AgentProvider = {
  ...codexTranscript,

  name: 'codex',
  supportsUnattended: true,
  supportsAllowedTools: false,
  permissionModes: ['bypassPermissions'],
  inheritEnv: ['OPENAI_*'],

  stopEventName: 'Stop',

  // Seen on codex workers that then sat at their prompt with a live session
  // (jahala/umbel#67): "unexpected status 404 Not Found: ..." on 2026-09-09 and
  // "... does not exist or you do not have access to it" on 2026-09-10.
  errorMatch: [/unexpected status \d{3}/i, /does not exist or you do not have access/i],

  // Codex's TUI shows up to three gates at startup: the update dialog (only
  // when an update is pending), the directory trust dialog (only if a codex
  // ignores the trust buildLaunch passes), and "Hooks need review" (whenever
  // umbel's hooks.json is new or changed for this CODEX_HOME). Each is matched
  // on its HIGHLIGHTED option (the line starting with ›), so the keys depend on
  // where the cursor actually sits, as claude's dialogs do. Relative keys sent
  // twice moved the cursor past the answer: codex keeps the hooks dialog on
  // screen while it writes the trust ("Trusting hooks..."), the loop read that
  // as swallowed keys and pressed Down+Enter again, which confirmed "Continue
  // without trusting", so no umbel hook loaded and workers never stopped
  // (verified on 0.154.0, 2026-10-22). Option text taken from that binary.
  // "Update now" runs `npm install -g` and must never be confirmed.
  startupDialogs: [
    { match: /^\s*›\s*1\. Update now/m, keys: ['Down', 'Enter'] },
    { match: /^\s*›\s*2\. Skip\s*$/m, keys: ['Enter'] },
    { match: /^\s*›\s*3\. Skip until next version/m, keys: ['Enter'] },
    { match: /^\s*›\s*1\. Yes, continue/m, keys: ['Enter'] },
    { match: /^\s*›\s*2\. No, quit/m, keys: ['Up', 'Enter'] },
    // Numbered (`› 1. Review hooks`) when every hook is new, unnumbered when
    // some changed; both recorded on 0.154.0.
    { match: /^\s*›\s*(?:\d\.\s*)?Review hooks\s*$/m, keys: ['Down', 'Enter'] },
    { match: /^\s*›\s*(?:\d\.\s*)?Trust all and continue\s*$/m, keys: ['Enter'] },
    { match: /^\s*›\s*(?:\d\.\s*)?Continue without trusting/m, keys: ['Up', 'Enter'] },
  ],
  // The idle prompt line (0.154.0: "› Ask Codex to do anything"; older builds:
  // "Implement {feature}"). The banner paints before the model has loaded and
  // before a late trust dialog, so it is not a ready signal
  // (test/fixtures/codex-0.154-startup.txt). The screen keeps re-rendering for
  // seconds after, hence the settle window.
  // Ready is the idle prompt line below a banner that names its model: the
  // prompt line paints while the model is still loading, and a dialog can open
  // after it (2026-10-22, "Hooks need review" ~2 s after spawn returned on a
  // loading banner, and the first prompt went into it).
  readyMatch:
    /model:\s+(?!loading)\S[^\n]*\n(?:(?!model:)[\s\S])*?› Ask Codex to do anything|Implement \{/,
  readySettleMs: 1500,
  // 0.154.0 with no credentials opens on its sign-in menu.
  signInMatch: /^\s*or connect an API key for usage-based billing\s*$/m,

  // Codex's TUI ignores a submitting Enter that lands immediately after the
  // pasted prompt — the text stays in the input box, unsent, and no turn runs.
  // A pause before Enter lets it ingest the paste. 750ms verified sufficient
  // against the real binary (an immediate Enter consistently failed).
  submitDelayMs: 750,
  // Even with the delay, 0.154.0 can keep a paste as this placeholder and never
  // run it (jahala/umbel#77); send presses Enter again while it is on the pane.
  pendingInput: (screen) => pendingInputLine(screen, /\[Pasted Content \d+ chars\]/),

  // Every codex worker shares one CODEX_HOME. codex keeps a part of each session
  // in its databases, so its own delete clears more than the rollout file. It
  // takes the id alone, and only with --force when no person is there to ask
  // (0.154.0).
  transcriptStore: {
    dir: (stateDir) => join(codexHomeIn(stateDir), 'sessions'),
    sessionId: (path) =>
      /\/rollout-[^/]*-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$/.exec(path)?.[1],
    remove: (bin, id) => [bin, 'delete', '--force', id],
    env: (stateDir) => ({ CODEX_HOME: codexHomeIn(stateDir) }),
  },

  buildLaunch(opts): ProviderLaunchSpec {
    // Hook delivery via a global $CODEX_HOME/hooks.json — NOT <cwd>/.codex/hooks.json,
    // which codex silently ignores inside linked git worktrees (verified against
    // 0.133.0; see docs/codex-worktree-hooks.md). umbel points the worker at an
    // isolated, shared CODEX_HOME under the state dir: auth.json is symlinked from
    // the user's real CODEX_HOME (no secret copy; token refresh shared) and
    // config.toml is copied once (carries model/endpoint/MCP, kept isolated so
    // codex's trust writes don't touch the user's global config). These three files
    // are `shared` — set up idempotently, never recorded per-session or cleaned on
    // kill. umbel's startup dialogs trust the hooks on first use.
    //
    // Schema: codex-rs/config/src/hook_config.rs (HooksFile, MatcherGroup,
    // HookHandlerConfig). timeout is in seconds, and matcher is optional.
    const run = (command: string): unknown[] => [
      { hooks: [{ type: 'command', command, timeout: 30 }] },
    ];
    const hooksJson = JSON.stringify({
      hooks: {
        Stop: run(opts.hooks.stopScriptPath),
        // Binds the worker's own codex session id (umbel#118). A codex the
        // worker starts inherits CODEX_HOME, so its Stop would otherwise settle
        // the worker's wait. The TUI fires this as the first turn starts, before
        // any tool call, with the same session_id as Stop (0.154.0).
        SessionStart: run(opts.hooks.bindScriptPath),
        // Fires when codex needs approval for a tool call, so a waiter returns
        // 'input' instead of hanging. Verified on 0.133.0.
        PermissionRequest: run(opts.hooks.notifyScriptPath),
      },
    });

    const args: string[] = [];
    if (opts.unattended === true || opts.permissionMode === 'bypassPermissions') {
      // Skip approval prompts + the sandbox so a conductor-driven worker (e.g.
      // the cross-provider audit) can run commands with no human present.
      // Safety is external — the worker runs in a disposable worktree, gated by
      // the audit.
      args.push('--dangerously-bypass-approvals-and-sandbox');
    }
    if (opts.model !== undefined) {
      args.push('--model', opts.model);
    }
    // codex asks whether to trust any directory it has not seen, and every
    // pleach worktree is one (umbel#112). Trust is keyed on the exact resolved
    // path; a trusted parent does not cover it. As a `-c` override nothing is
    // written to config.toml. The inline table is required: the dotted form
    // `projects."<path>".trust_level` was ignored by 0.154.0.
    args.push('-c', `projects={${JSON.stringify(opts.realCwd)}={trust_level="trusted"}}`);

    const codexHome = codexHomeIn(opts.stateDir);
    return {
      bin: 'codex',
      args,
      env: { CODEX_HOME: codexHome },
      files: [
        { path: join(codexHome, 'hooks.json'), content: hooksJson, mode: 0o644, shared: true },
        {
          path: join(codexHome, 'auth.json'),
          symlinkTo: join(opts.userCodexHome, 'auth.json'),
          shared: true,
        },
        {
          path: join(codexHome, 'config.toml'),
          copyFrom: join(opts.userCodexHome, 'config.toml'),
          ifAbsent: true,
          shared: true,
        },
      ],
    };
  },
};
