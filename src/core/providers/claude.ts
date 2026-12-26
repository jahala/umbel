import { claudeSettings } from './claude-settings.ts';
import { claudeTranscript } from './claude-transcript.ts';
import type { AgentProvider, ProviderLaunchSpec } from './types.ts';

// ---------------------------------------------------------------------------
// The input box
// ---------------------------------------------------------------------------

const RULE = /^─{10,}/;
const squash = (text: string): string => text.replace(/\s+/g, '');

// PURE. What claude's input box holds: the rows between the last two rules on
// the screen, the first one behind its ❯. Undefined when there is no box, as
// while a dialog has the keyboard.
function inputBox(screen: string): string | undefined {
  const lines = screen.split('\n').map((line) => line.trimEnd());
  const bottom = lines.findLastIndex((line) => RULE.test(line));
  const top = lines.slice(0, Math.max(bottom, 0)).findLastIndex((line) => RULE.test(line));
  const rows = lines.slice(top + 1, bottom);
  if (top === -1 || rows[0]?.startsWith('❯') !== true) return undefined;
  return rows
    .map((row) => row.replace(/^❯?\s*/, ''))
    .join(' ')
    .trim();
}

// PURE. The box also shows text nobody typed: a placeholder before the first
// turn and a suggested next prompt after each one. Only the prompt itself, or
// the token a long paste is shown as, counts as still pending.
function claudePendingInput(screen: string, prompt: string): string | undefined {
  const held = inputBox(screen);
  if (held === undefined || held === '') return undefined;
  const isPrompt = squash(prompt).startsWith(squash(held));
  return isPrompt || held.startsWith('[Pasted text') ? held : undefined;
}

export const ClaudeProvider: AgentProvider = {
  ...claudeTranscript,

  name: 'claude',
  supportsUnattended: true,
  supportsAllowedTools: true,
  supportsClean: true,
  permissionModes: 'any',
  inheritEnv: [
    'ANTHROPIC_*',
    'CLAUDE_CONFIG_DIR',
    'CLAUDE_CODE_OAUTH_TOKEN',
    'CLAUDE_CODE_USE_BEDROCK',
    'CLAUDE_CODE_USE_VERTEX',
    'CLAUDE_CODE_USE_FOUNDRY',
  ],

  stopEventName: 'Stop',

  // Claude's input loop can take a pasted prompt and its Enter as one gulp
  // while startup work is still settling: no turn starts and the prompt sits
  // in the input box. Measured against 2.1.306 at 700 characters, sending the
  // moment spawn returned: 3 of 10 sends lost the Enter, none of 10 with this
  // pause.
  submitDelayMs: 750,

  // UserPromptSubmit fires when a submitted prompt starts a turn, so send can
  // prove the prompt landed (umbel#121). Registered in buildSettingsJson. It
  // fires at once even for a prompt queued onto a turn already running.
  turnStartEvent: 'turn-start',

  pendingInput: claudePendingInput,
  // The two lines 2.1.358 ends such a notice with, whatever it is about. The
  // first repeats the prompt that waits, the second names the key (umbel#206).
  noticeMatch: /^ *Sends when this closes: .*$[\s\S]*^ *enter to confirm · esc to close *$/m,
  // The status line under the input box while a turn runs.
  busyMatch: /esc to interrupt/,
  optionDialog: /^\s*❯ \d+\. /m,

  // Claude Code prints "⏺ API Error: <status> ..." when a request fails
  // (jahala/umbel#67); it retries on its own, so only a still pane settles. A
  // provider that refuses the turn outright (out of credit: "⏺ API Error: 402
  // Insufficient Balance", seen on a DeepSeek-backed worker on 2026-10-22) fires
  // no Stop, only the idle notification, so `wait` also reads this line for its
  // `input` message (umbel#129). Anchored to the marker: a worker's own reply or
  // diff can carry the same words, but not behind the CLI's message marker on
  // its own line.
  errorMatch: [/^⏺\s*API Error:/m],

  // Matched on the HIGHLIGHTED line (❯) rather than the dialog's prose, because
  // the right keys depend on where the cursor actually sits. Claude Code 2.1.261
  // defaults the trust prompt to "No, exit", and a bare Enter there exits the
  // worker — verified against the real binary. The previous matcher assumed the
  // opposite default and pressed it. Anchoring to the cursor also makes wording
  // drift fail safe: nothing matches, so the worker parks on the dialog instead
  // of being killed by a keystroke aimed at the wrong line.
  startupDialogs: [
    { match: /❯\s*No, exit/, keys: ['Down', 'Enter'] },
    // Reachable when a retry lands after Down already moved the selection.
    { match: /❯\s*Yes, I trust this folder/, keys: ['Enter'] },
    // CLAUDE.md importing files outside the cwd. Here the default is also the
    // conservative answer, and the worker proceeds either way.
    { match: /❯\s*No, disable external imports/, keys: ['Enter'] },
  ],
  // The input box, whatever is in it. The words in and under it come and go: a
  // home with no history gets no `Try "…"`, and the footer names the mode.
  readyMatch: /^─{10,}.*\n❯(?:.*\n){1,4}?─{10,}/m,
  // With no credentials, 2.1.276 opens on its first-run setup (a theme picker)
  // and then its login menu; either means a person must run claude once here.
  signInMatch:
    /^\s*(?:Select login method:|Choose the text style that looks best with your terminal)\s*$/m,
  // Hitting the account's usage limit opens a dialog and waits there, firing the
  // same Notification as an input prompt, so a wait could not tell a quota from
  // a question. The binary (2.1.308) composes the line as `You've hit your
  // <limit> · resets <time>`; the limits are session, weekly, Opus, Sonnet,
  // Fable and usage credit. Each further ` · ` segment is a hint the binary
  // appends. `You've used <n>% of your <limit>` is a warning shown while the
  // worker keeps working (status reports it as quota), so it is not matched.
  // Whole-line, like signInMatch: a worker's own output can quote the words.
  limitMatch:
    /^\s*You've hit your (?:session|weekly|Opus|Sonnet|Fable|usage credit) limit(?: · [^·\n]*)*\s*$/m,

  buildLaunch(opts): ProviderLaunchSpec {
    const args = ['--settings', claudeSettings(opts)];
    // No user, project or local settings, which takes their CLAUDE.md files, skills
    // and plugins along, no MCP server but one named on this line, and no hold of the
    // person's browser, which a switch outside those settings gives. The hooks in
    // --settings still run, which --bare and --safe-mode would stop.
    if (opts.clean === true)
      args.push('--setting-sources', '', '--strict-mcp-config', '--no-chrome');
    if (opts.model !== undefined) {
      args.push('--model', opts.model);
    }

    return {
      bin: 'claude',
      args,
      env: {},
      files: [],
    };
  },

  // The interactive Claude TUI auths via subscription, or via
  // ANTHROPIC_AUTH_TOKEN for a custom Anthropic-compatible endpoint. An
  // ANTHROPIC_API_KEY the worker merely INHERITED then both contradicts that
  // token and trips Claude Code's "Detected a custom API key… use this key?"
  // prompt — wedging the worker. The two are mutually exclusive, so when a
  // custom AUTH_TOKEN is present we drop the API key.
  reconcileEnv(env: Record<string, string>): Record<string, string> {
    if (!env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY === undefined) return env;
    const reconciled = { ...env };
    delete reconciled.ANTHROPIC_API_KEY;
    return reconciled;
  },
};
