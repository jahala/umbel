import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ClaudeProvider } from '../../../src/core/providers/claude.ts';
import { CodexProvider } from '../../../src/core/providers/codex.ts';
import { GeminiProvider } from '../../../src/core/providers/gemini.ts';
import { OpenCodeProvider } from '../../../src/core/providers/opencode.ts';
import {
  matchedLine,
  nextStartupDialog,
  type StartupDialog,
} from '../../../src/core/startup-dialogs.ts';

const CODEX_DIALOGS: readonly StartupDialog[] = [
  { match: /trust the contents of this directory/i, keys: ['Enter'] },
  { match: /hooks need review/i, keys: ['Down', 'Enter'] },
];

describe('nextStartupDialog', () => {
  test('returns index of first matching, not-yet-fired dialog', () => {
    const pane = 'Do you trust the contents of this directory?\n1. Yes, continue';
    expect(nextStartupDialog(pane, CODEX_DIALOGS, new Set())).toBe(0);
  });

  test('skips an already-fired dialog even if it still matches the pane', () => {
    const pane = 'Do you trust the contents of this directory?';
    expect(nextStartupDialog(pane, CODEX_DIALOGS, new Set([0]))).toBeNull();
  });

  test('matches the second dialog once it appears', () => {
    const pane = 'Hooks need review\n1. Review hooks\n2. Trust all and continue';
    expect(nextStartupDialog(pane, CODEX_DIALOGS, new Set([0]))).toBe(1);
  });

  test('returns null when no dialog matches (e.g. main UI)', () => {
    const pane = '>_ OpenAI Codex (v0.133.0)\nImplement {feature}';
    expect(nextStartupDialog(pane, CODEX_DIALOGS, new Set())).toBeNull();
  });

  test('returns null for empty dialog list', () => {
    expect(nextStartupDialog('anything', [], new Set())).toBeNull();
  });

  test('returns the lowest not-yet-fired index when multiple match', () => {
    // Contrived pane containing both markers; index 0 not fired → returns 0.
    const pane = 'trust the contents of this directory ... hooks need review';
    expect(nextStartupDialog(pane, CODEX_DIALOGS, new Set())).toBe(0);
    // index 0 fired → returns 1.
    expect(nextStartupDialog(pane, CODEX_DIALOGS, new Set([0]))).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// umbel#105: a CLI with no credentials opens on its sign-in screen and stays
// there until a person acts. Each provider names that screen. The panes below
// are the installed binaries', captured with an empty config home.
// ---------------------------------------------------------------------------

const FIXTURES = join(import.meta.dir, '../../fixtures');
const pane = (file: string): string => readFileSync(join(FIXTURES, file), 'utf8');

describe('signInMatch', () => {
  test.each([
    [
      'claude, first-run setup',
      ClaudeProvider,
      'sign-in/claude-2.1.276-theme.txt',
      'Choose the text style that looks best with your terminal',
    ],
    ['claude', ClaudeProvider, 'sign-in/claude-2.1.276-login.txt', 'Select login method:'],
    [
      'codex',
      CodexProvider,
      'sign-in/codex-0.154.0-sign-in.txt',
      'or connect an API key for usage-based billing',
    ],
    [
      'gemini',
      GeminiProvider,
      'sign-in/gemini-0.46.0-sign-in.txt',
      'How would you like to authenticate for this project?',
    ],
  ])('names the line of %s', (_, provider, file, line) => {
    expect(matchedLine(pane(file), provider.signInMatch)).toBe(line);
  });

  test('a CLI that started is not at its sign-in screen', () => {
    expect(matchedLine(pane('codex-0.154-startup.txt'), CodexProvider.signInMatch)).toBeUndefined();
  });

  test("the phrase in a worker's own output is not the sign-in screen", () => {
    // A worker working on this code shows the phrase on its pane, in a diff or
    // a reply. Only a line that is the phrase alone is the screen.
    const worker = [
      '  12 +  signInMatch: /^\\s*Select login method:\\s*$/m,',
      '⏺ The claude menu reads "Select login method:" when it has no credentials.',
    ].join('\n');
    expect(matchedLine(worker, ClaudeProvider.signInMatch)).toBeUndefined();
  });

  test('opencode has no sign-in screen', () => {
    expect(OpenCodeProvider.signInMatch).toBeUndefined();
    expect(matchedLine('anything', undefined)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// umbel#166: gemini 0.46 shows the same authentication menu on any startup
// authentication failure, with the real error in a row of that panel. The menu
// alone says "not signed in"; the row says why.
// ---------------------------------------------------------------------------
const GEMINI_AUTH_FAILURE =
  'Failed to sign in. Message: This client is no longer supported for Gemini Code Assist for ' +
  'individuals. To continue using Gemini, please migrate to the Antigravity suite of products: ' +
  'https://antigravity.google';

describe('the cause beside a sign-in screen', () => {
  test('gemini carries the failure its panel shows', () => {
    expect(GeminiProvider.signInCause?.(pane('sign-in/gemini-0.46.0-sign-in-error.txt'))).toBe(
      GEMINI_AUTH_FAILURE,
    );
  });

  test('gemini with no credentials names no cause', () => {
    // The panel's same row reads "No authentication method selected." there,
    // which is the state the refusal already reports.
    expect(GeminiProvider.signInCause?.(pane('sign-in/gemini-0.46.0-sign-in.txt'))).toBeUndefined();
  });

  test('a working pane names no cause', () => {
    expect(GeminiProvider.signInCause?.('✦ Reading the repository')).toBeUndefined();
  });
});

const held = (pane: string): string | undefined => CodexProvider.pendingInput?.(pane, 'any');

describe('codex pendingInput', () => {
  test('codex placeholder in the input box, trailing blank rows below → that line', () => {
    const pane = [
      '› Ask Codex to do anything',
      'go',
      '› [Pasted Content 1125 chars]',
      '',
      '',
      '',
    ].join('\n');
    expect(held(pane)).toBe('› [Pasted Content 1125 chars]');
  });

  test('placeholder above a started turn is history → not pending', () => {
    const pane = [
      '› [Pasted Content 1125 chars]',
      '• Working (3s • esc to interrupt)',
      'line 1',
      'line 2',
      'line 3',
      'line 4',
      '› Ask Codex to do anything',
      '? for shortcuts',
    ].join('\n');
    expect(held(pane)).toBeUndefined();
  });

  test('pane without the placeholder → not pending', () => {
    expect(held('• Working\n')).toBeUndefined();
  });
});

// Screens captured from Claude Code 2.1.358 ten seconds after a prompt was typed
// at a worker spawned a moment before.

const PROMPT =
  'Use no tools. Reply with only the word ok12, please, and then nothing else at all, thank you.';
const RULE = '─'.repeat(80);

const HELD = `▝▜██████▀  Haiku 5.5 with medium effort · Claude Ultra

${RULE}
❯ Use no tools. Reply with only the word ok12, please, and then nothing else
  at all, thank you.
${RULE}
  ⏸ manual mode on
`;

const TAKEN = `❯ Use no tools. Reply with only the word ok8, please, and then nothing else at
  all, thank you.

✶ Doing… (running UserPromptSubmit hook · 6s)

${RULE}
❯ 
${RULE}
  ⏸ manual mode on · esc to interrupt · ← 1 agent
`;

const pending = (screen: string, prompt: string): string | undefined =>
  ClaudeProvider.pendingInput?.(screen, prompt);

describe('claude — is the prompt still in the input box?', () => {
  test('a prompt that was typed and never submitted, wrapped over two rows', () => {
    expect(pending(HELD, PROMPT)).toContain('Use no tools.');
  });

  test('a prompt that moved into the conversation is not pending', () => {
    expect(pending(TAKEN, PROMPT.replace('ok12', 'ok8'))).toBeUndefined();
  });

  test('the box placeholder and a suggested next prompt are not the prompt', () => {
    const box = (text: string): string => `${RULE}\n❯ ${text}\n${RULE}\n  ? for shortcuts\n`;
    expect(pending(box('Try "how does types.ts work?"'), PROMPT)).toBeUndefined();
    expect(pending(box('check that the probe file exists'), PROMPT)).toBeUndefined();
  });

  test('a long paste is shown as a placeholder of its own', () => {
    const screen = `${RULE}\n❯ [Pasted text #1 +14 lines]\n${RULE}\n  ? for shortcuts\n`;
    expect(pending(screen, 'line one\nline two')).toBe('[Pasted text #1 +14 lines]');
  });

  test('a screen with no input box, such as a permission dialog, holds nothing', () => {
    const dialog = `${RULE}\n Bash command\n Do you want to proceed?\n ❯ 1. Yes\n   2. No\n`;
    expect(pending(dialog, '1')).toBeUndefined();
  });

  test('a turn in progress says so on the screen', () => {
    expect(ClaudeProvider.busyMatch?.test(TAKEN)).toBe(true);
    expect(ClaudeProvider.busyMatch?.test(HELD)).toBe(false);
  });
});

describe('claude — is it ready to be typed at?', () => {
  const box = (text: string): string =>
    `${RULE}\n❯ ${text}\n${RULE}\n  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents\n`;
  const ready = (screen: string): boolean => ClaudeProvider.readyMatch?.test(screen) === true;

  test('an empty box counts, as in a home where claude has no suggestion to make', () => {
    expect(ready(` ▐▛███▛█   Claude Code v2.1.358\n\n\n${box('')}`)).toBe(true);
  });

  test('so does a box with a suggestion in it', () => {
    expect(ready(box('Try "fix lint errors"'))).toBe(true);
  });

  test('a first-start question has a rule and a ❯ but no box', () => {
    const trust = `${RULE}\n Trust this folder?\n\n ❯ No, exit\n   Yes, I trust this folder\n\n enter to confirm · esc to cancel\n`;
    expect(ready(trust)).toBe(false);
  });
});
