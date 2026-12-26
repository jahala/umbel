import { describe, expect, test } from 'bun:test';
import { ClaudeProvider } from '../../src/core/providers/claude.ts';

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
