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

// NOTE: Gemini has no `--settings '<inline-json>'` equivalent (unlike Claude).
// The only way to install hooks is to write `<cwd>/.gemini/settings.json` to
// disk before launch. The operations layer writes the file (via launchSpec.files)
// and removes it on session kill (via meta.providerFiles). This overwrites any
// existing project-level `.gemini/settings.json` — known v3 limitation; user's
// existing project settings are not merged. Document before widening to shared
// codebases.
export const GeminiProvider: AgentProvider = {
  ...geminiTranscript,

  name: 'gemini',
  supportsUnattended: true,
  supportsAllowedTools: false,
  permissionModes: [],
  inheritEnv: ['GEMINI_API_KEY', 'GEMINI_MODEL', 'GOOGLE_*'],

  stopEventName: 'AfterAgent',

  // Gemini 0.44's TUI shows a folder-trust prompt on first launch in a fresh
  // cwd (verified against the real binary): "Do you trust the files in this
  // folder?" with options 1. Trust folder / 2. Trust parent / 3. Don't. Default
  // ● is option 1 (trust this folder) — a single Enter accepts it, which also
  // enables hook/MCP/settings loading for the dir. The "update available"
  // notice is a non-interactive info box (no dismissal). Wording ("the files in
  // this folder") differs from claude/codex, so it needs its own matcher.
  //
  // No readyMatch: gemini's welcome banner ("Gemini CLI v…", "Tips for getting
  // started") renders ABOVE the trust dialog in the same frame, so a
  // banner-based readyMatch could short-circuit before the dialog is dismissed.
  // So the startup loop polls to its timeout, watching for the sign-in panel,
  // which paints after the trust dialog is answered (umbel#166). Correct, only
  // slower; a verified main-UI readyMatch would make it fast.
  //
  // NOTE: gemini must already be authenticated (a one-time `gemini` → Sign in
  // with Google). On an unauthenticated machine an auth-method prompt appears
  // AFTER trust; umbel does not auto-dismiss it (completing OAuth needs a
  // browser, and silently picking an auth method is a poor default).
  startupDialogs: [{ match: /trust the files in this folder/i, keys: ['Enter'] }],
  // 0.46.0 opens on this menu when it has no credentials and when a credential
  // refresh fails; the failure is a row of the menu, which signInCause reads
  // (umbel#166).
  signInMatch: SIGN_IN_QUESTION,
  signInCause: extractGeminiSignInCause,

  buildLaunch(opts): ProviderLaunchSpec {
    const settingsPath = join(opts.cwd, '.gemini', 'settings.json');

    // timeout is in milliseconds, unlike codex. matcher "*" is the only value
    // AfterAgent supports, and Notification takes none.
    const run = (name: string, command: string): unknown[] => [
      { type: 'command', command, name, timeout: 60000 },
    ];
    const settingsJson = JSON.stringify({
      hooks: {
        AfterAgent: [{ matcher: '*', hooks: run('umbel-stop', opts.hooks.stopScriptPath) }],
        // notification_type ToolPermission fires when gemini shows a permission
        // prompt (0.44.0).
        Notification: [{ hooks: run('umbel-notify', opts.hooks.notifyScriptPath) }],
      },
    });

    const args: string[] = [];
    if (opts.unattended === true) {
      // gemini is the only provider with a separate escape for the workspace
      // trust prompt, and it needs it: every fleet worktree is a brand-new
      // directory, so trust would be asked on the first launch of every worker.
      args.push('--approval-mode', 'yolo', '--skip-trust');
    }
    if (opts.model !== undefined) {
      args.push('--model', opts.model);
    }

    return {
      bin: 'gemini',
      args,
      env: {},
      files: [{ path: settingsPath, content: settingsJson }],
    };
  },
};
