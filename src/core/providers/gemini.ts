import { join } from 'node:path';
import { geminiTranscript } from './gemini-transcript.ts';
import type { AgentProvider, ProviderLaunchSpec } from './types.ts';

// ---------------------------------------------------------------------------
// Sign-in panel
// ---------------------------------------------------------------------------

// gemini 0.46 opens on this panel both when it has no credentials and when a
// credential refresh fails: useAuthCommand sets the dialog's authError to any
// refresh failure, and AuthDialog renders it in the row between the options
// and "(Use Enter to select)". Captured on 0.46.0 with a valid token in
// test/fixtures/sign-in/gemini-0.46.0-sign-in-error.txt. Reading that row
// backward from the closing line keeps the wrapped message and drops the
// panel's options and static copy.
const SIGN_IN_QUESTION = /^[\s│]*How would you like to authenticate for this project\?[\s│]*$/m;
const SIGN_IN_ENTER = /^[\s│]*\(Use Enter to select\)[\s│]*$/;
const SIGN_IN_OPTION = /^[\s│]*(?:[●○]\s*)?\d+\.\s+\S/;
// The row also carries these when nothing failed. They restate that the worker
// has no credentials, which the refusal already says, so they are not a cause.
const SIGN_IN_STATE_LINES = ['No authentication method selected.', 'Existing API key detected'];

function trimPaneEdges(line: string): string {
  return line.replace(/^[\s│]+|[\s│]+$/g, '');
}

function extractGeminiSignInCause(pane: string): string | undefined {
  const lines = pane.split('\n');
  const start = lines.findIndex((line) => SIGN_IN_QUESTION.test(line));
  if (start < 0) return undefined;
  const end = lines.findIndex((line, i) => i > start && SIGN_IN_ENTER.test(line));
  if (end < 0) return undefined;

  const block: string[] = [];
  for (let i = end - 1; i > start; i--) {
    const raw = lines[i] ?? '';
    if (SIGN_IN_OPTION.test(raw)) break;
    const text = trimPaneEdges(raw);
    if (text === '') {
      if (block.length > 0) break;
      continue;
    }
    block.unshift(text);
  }

  const cause = block.join(' ');
  if (cause === '') return undefined;
  if (SIGN_IN_STATE_LINES.some((state) => cause.startsWith(state))) return undefined;
  return cause;
}

// ---------------------------------------------------------------------------
// GeminiProvider
// ---------------------------------------------------------------------------

// gemini takes hooks from its settings files alone, and 0.46.0 runs none from a
// project's own `.gemini/settings.json`. GEMINI_CLI_SYSTEM_DEFAULTS_PATH names the
// file it reads first, so umbel keeps its hooks in its own state directory: the
// user's and the project's settings are neither touched nor replaced, and their
// hooks are added to umbel's.
export const GeminiProvider: AgentProvider = {
  ...geminiTranscript,

  name: 'gemini',
  supportsUnattended: true,
  supportsAllowedTools: false,
  supportsClean: false,
  permissionModes: [],
  inheritEnv: ['GEMINI_API_KEY', 'GEMINI_MODEL', 'GOOGLE_*'],

  stopEventName: 'AfterAgent',

  // BeforeAgent fires when a submitted prompt begins a turn.
  turnStartEvent: 'turn-start',

  // The input box shows up to seconds before gemini takes prompts, and one typed
  // meanwhile is lost. Its SessionStart hook fires once it does. The sign-in panel
  // can still replace the box just after it first shows, hence the settle window.
  readyMatch: /^\s*[>*]\s+Type your message or @path\/to\/file\s*$/m,
  readyEvent: 'worker-session',
  readySettleMs: 1500,
  // gemini takes an Enter that comes right behind pasted text as part of the text.
  submitDelayMs: 750,

  optionDialog: /^[\s│]*● \d+\. /m,

  // 0.46.0 opens on this menu when it has no credentials and when a credential
  // refresh fails; the failure is a row of the menu, which signInCause reads
  // (umbel#166).
  signInMatch: SIGN_IN_QUESTION,
  signInCause: extractGeminiSignInCause,

  buildLaunch(opts): ProviderLaunchSpec {
    // timeout is in milliseconds, unlike codex. A matcher is optional.
    const run = (name: string, command: string): unknown[] => [
      { hooks: [{ type: 'command', command, name, timeout: 60000 }] },
    ];
    const defaults = join(opts.stateDir, 'gemini', 'system-defaults.json');

    // umbel starts a worker where it was told to, so the question whether to trust
    // the folder is already answered. The dialog restarts the CLI, and types over
    // whatever was sent meanwhile.
    const args = ['--skip-trust'];
    if (opts.unattended === true) args.push('--approval-mode', 'yolo');
    if (opts.model !== undefined) args.push('--model', opts.model);

    return {
      bin: 'gemini',
      args,
      env: { GEMINI_CLI_SYSTEM_DEFAULTS_PATH: defaults },
      files: [
        {
          path: defaults,
          content: JSON.stringify({
            // Its dialog wants keys. Without the tool gemini asks in its answer.
            tools: { exclude: ['ask_user'] },
            hooks: {
              // Names the transcript and binds the worker's own session id, so a
              // gemini that this one starts, which reads the same file, is ignored.
              SessionStart: run('umbel-bind', opts.hooks.bindScriptPath),
              BeforeAgent: run('umbel-turn-start', opts.hooks.turnStartScriptPath),
              AfterAgent: run('umbel-stop', opts.hooks.stopScriptPath),
              Notification: run('umbel-notify', opts.hooks.notifyScriptPath),
            },
          }),
        },
      ],
    };
  },
};
