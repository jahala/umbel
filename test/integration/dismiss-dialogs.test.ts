import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ClaudeProvider } from '../../src/core/providers/claude.ts';
import { CodexProvider } from '../../src/core/providers/codex.ts';
import { GeminiProvider } from '../../src/core/providers/gemini.ts';
import { watchStartup } from '../../src/operations/spawn/startup.ts';

// ---------------------------------------------------------------------------
// watchStartup drives the poll/dismiss loop with a scripted fake
// tmux. capturePane returns a sequence of panes (dialog 1 → dialog 2 → main
// UI); sendKeys records what was sent. Verifies the real CodexProvider specs
// produce the correct keystroke sequence (Enter, then Down+Enter).
// ---------------------------------------------------------------------------

function makeFakeTmux(panes: string[]) {
  const sent: string[][] = [];
  let call = 0;
  return {
    sent,
    tmux: {
      // Return each scripted pane once, then repeat the last one.
      capturePane: async (_name: string, _lines?: number): Promise<string> => {
        const pane = panes[Math.min(call, panes.length - 1)] ?? '';
        call++;
        return pane;
      },
      sendKeys: async (_name: string, keys: readonly string[]): Promise<void> => {
        sent.push([...keys]);
      },
      // The worker is up throughout; a dead pane ends the loop early.
      paneState: async () => ({ exists: true, dead: false }),
    },
  };
}

describe('watchStartup (CodexProvider specs)', () => {
  // codex 0.154.0, recorded on the real binary 2026-10-22: after Down+Enter
  // reaches "Trust all and continue", codex prints "Trusting hooks..." and keeps
  // the dialog on screen while it writes the trust. A second Down+Enter there
  // moved the cursor to "Continue without trusting" and confirmed it, so no
  // umbel hook loaded and the worker never reported a stop.
  test('a hooks dialog still on screen while trusting gets no second Down', async () => {
    const review = [
      '  Hooks need review',
      '  1 hook is new or changed.',
      '  Hooks can run outside the sandbox after you trust them.',
      '›    Review hooks',
      '     Trust all and continue',
      "     Continue without trusting (hooks won't run)",
      '  Press enter to confirm or esc to go back',
    ].join('\n');
    const trusting = [
      '  Hooks need review',
      '  1 hook is new or changed.',
      '  Hooks can run outside the sandbox after you trust them.',
      '  Trusting hooks...',
      '     Review hooks',
      '›    Trust all and continue',
      "     Continue without trusting (hooks won't run)",
      '  Press enter to confirm or esc to go back',
    ].join('\n');
    const { sent, tmux } = makeFakeTmux([
      review,
      trusting,
      trusting,
      '>_ OpenAI Codex (v0.154.0)\n│ model:       gpt-6-astra   /model to change │\n› Ask Codex to do anything',
    ]);

    await watchStartup({ tmux } as never, 'sess', CodexProvider);

    expect(sent[0]).toEqual(['Down', 'Enter']);
    expect(sent.slice(1).flat()).not.toContain('Down');
  });

  // On a CODEX_HOME where every hook is new, 0.154.0 numbers the options;
  // where some hooks changed, it does not (both recorded 2026-10-22).
  test('the numbered hooks dialog of a fresh home is answered Trust all', async () => {
    const numbered = [
      '  Hooks need review',
      '  Hooks can run outside the sandbox after you trust them.',
      '› 1. Review hooks',
      '  2. Trust all and continue',
      "  3. Continue without trusting (hooks won't run)",
    ].join('\n');
    const { sent, tmux } = makeFakeTmux([
      numbered,
      '>_ OpenAI Codex (v0.154.0)\nImplement {feature}',
    ]);

    await watchStartup({ tmux } as never, 'sess', CodexProvider);

    expect(sent).toEqual([['Down', 'Enter']]);
  });

  test('an update dialog whose cursor already left "Update now" is not moved again', async () => {
    const skipHighlighted = [
      '  ✨ Update available! 0.154.0 -> 0.163.0',
      '  1. Update now (runs `npm install -g @openai/codex`)',
      '› 2. Skip',
      '  3. Skip until next version',
      '  Press enter to continue',
    ].join('\n');
    const { sent, tmux } = makeFakeTmux([
      skipHighlighted,
      '>_ OpenAI Codex (v0.154.0)\n│ model:       gpt-6-astra   /model to change │\n› Ask Codex to do anything',
    ]);

    await watchStartup({ tmux } as never, 'sess', CodexProvider);

    expect(sent).toEqual([['Enter']]);
  });

  test('dismisses both codex dialogs with Enter then Down+Enter', async () => {
    const { sent, tmux } = makeFakeTmux([
      'Do you trust the contents of this directory?\n› 1. Yes, continue\n  2. No, quit',
      'Hooks need review\n›    Review hooks\n     Trust all and continue\n     Continue without trusting',
      '>_ OpenAI Codex (v0.133.0)\ndirectory: /tmp/x\nImplement {feature}',
    ]);

    await watchStartup({ tmux } as never, 'sess', CodexProvider);

    expect(sent).toEqual([['Enter'], ['Down', 'Enter']]);
  });

  test('full 3-dialog sequence (update → trust → hooks) → Skip, Enter, Trust-all', async () => {
    const { sent, tmux } = makeFakeTmux([
      'Update available! 0.133.0 -> 0.135.0\n› 1. Update now\n  2. Skip\n  3. Skip until next version',
      'Do you trust the contents of this directory?\n› 1. Yes, continue\n  2. No, quit',
      'Hooks need review\n›    Review hooks\n     Trust all and continue\n     Continue without trusting',
      '>_ OpenAI Codex (v0.133.0)\nImplement {feature}',
    ]);

    await watchStartup({ tmux } as never, 'sess', CodexProvider);

    // Update → Skip (Down,Enter); Trust → Enter; Hooks → Trust-all (Down,Enter).
    // Critically, the FIRST keystroke is NOT a bare Enter (which would hit the
    // dangerous "Update now" default).
    expect(sent).toEqual([['Down', 'Enter'], ['Enter'], ['Down', 'Enter']]);
  });

  test('already-trusted cwd (no dialogs, straight to main UI) sends nothing', async () => {
    const { sent, tmux } = makeFakeTmux([
      '>_ OpenAI Codex (v0.133.0)\ndirectory: /tmp/x\nImplement {feature}',
    ]);

    await watchStartup({ tmux } as never, 'sess', CodexProvider);

    expect(sent).toEqual([]);
  });

  test('only the first dialog appears (second never shown) → only Enter sent', async () => {
    // Dir-trust dialog, then straight to main UI (e.g. no hooks configured).
    const { sent, tmux } = makeFakeTmux([
      'Do you trust the contents of this directory?\n› 1. Yes, continue',
      '>_ OpenAI Codex\nImplement {feature}',
    ]);

    await watchStartup({ tmux } as never, 'sess', CodexProvider);

    expect(sent).toEqual([['Enter']]);
  });

  test('empty dialog list is a no-op', async () => {
    const { sent, tmux } = makeFakeTmux(['anything']);
    await watchStartup({ tmux } as never, 'sess', {});
    expect(sent).toEqual([]);
  });
});

describe('watchStartup (GeminiProvider specs)', () => {
  // umbel#166: the same panel, with the failure gemini shows inside it.
  test('returns the sign-in line and the failure the panel shows', async () => {
    const screen = readFileSync(
      join(import.meta.dir, '../fixtures/sign-in/gemini-0.46.0-sign-in-error.txt'),
      'utf8',
    );
    const { tmux } = makeFakeTmux([screen]);

    const result = await watchStartup({ tmux } as never, 'sess', GeminiProvider);

    expect(result).toEqual({
      line: 'How would you like to authenticate for this project?',
      cause:
        'Failed to sign in. Message: This client is no longer supported for Gemini Code Assist for ' +
        'individuals. To continue using Gemini, please migrate to the Antigravity suite of products: ' +
        'https://antigravity.google',
    });
  });

  test('returns only the line when the panel shows no failure', async () => {
    const screen = readFileSync(
      join(import.meta.dir, '../fixtures/sign-in/gemini-0.46.0-sign-in.txt'),
      'utf8',
    );
    const { tmux } = makeFakeTmux([screen]);

    const result = await watchStartup({ tmux } as never, 'sess', GeminiProvider);

    expect(result).toEqual({
      line: 'How would you like to authenticate for this project?',
      cause: undefined,
    });
  });

  test('the recorded input box ends the watch of a begun session, with nothing typed', async () => {
    const screen = readFileSync(
      join(import.meta.dir, '../fixtures/gemini/0.46.0-ready.txt'),
      'utf8',
    );
    const { sent, tmux } = makeFakeTmux(['Gemini CLI v0.46.0', screen]);
    const fs = { eventMtime: async () => 1 };

    expect(await watchStartup({ tmux, fs } as never, 'sess', GeminiProvider)).toBeUndefined();
    expect(sent).toEqual([]);
  });
});

describe('watchStartup (dialog-less warm-up via readyMatch)', () => {
  // opencode has no startup dialogs but DOES have a readyMatch. The loop must
  // poll until the UI renders (warm-up) so the first send doesn't race boot —
  // returning immediately on empty dialogs (the old behaviour) dropped the
  // first prompt into a still-booting TUI.
  test('empty dialogs + readyMatch: polls until ready, sends nothing', async () => {
    let captures = 0;
    const panes = ['booting…', 'booting…', 'Ask anything...'];
    let sentCount = 0;
    const tmux = {
      capturePane: async () => panes[Math.min(captures++, panes.length - 1)] ?? '',
      sendKeys: async () => {
        sentCount++;
      },
      paneState: async () => ({ exists: true, dead: false }),
    };
    await watchStartup({ tmux } as never, 'sess', { readyMatch: /Ask anything\.\.\./ });
    expect(captures).toBeGreaterThan(1); // polled — did NOT return immediately
    expect(sentCount).toBe(0); // no dialogs → no keystrokes
  });
});

// ---------------------------------------------------------------------------
// Claude's dialogs. Pane text below is verbatim from Claude Code 2.1.261,
// captured 2026-09-05 by launching the real binary in an untrusted clone.
// The keys matter: pressing Enter on the trust prompt was tested against the
// real binary and it EXITS — a bare Enter kills the worker.
// ---------------------------------------------------------------------------

const TRUST_ON_NO = [
  ' Accessing workspace:',
  ' Quick safety check: Is this a project you created or one you trust?',
  ' ❯ No, exit',
  '   Yes, I trust this folder',
  ' Enter to confirm · Esc to cancel',
].join('\n');

const TRUST_ON_YES = [
  ' Quick safety check: Is this a project you created or one you trust?',
  '   No, exit',
  ' ❯ Yes, I trust this folder',
  ' Enter to confirm · Esc to cancel',
].join('\n');

const EXTERNAL_IMPORTS = [
  '  Allow external CLAUDE.md file imports?',
  "  This project's CLAUDE.md imports files outside the current working directory.",
  '  ❯ No, disable external imports',
  '    Yes, allow external imports',
  '  Enter to confirm · Esc to cancel',
].join('\n');

const CLAUDE_MAIN_UI = [
  '─'.repeat(80),
  '❯ Try "fix lint errors"',
  '─'.repeat(80),
  '  ⏵⏵ auto mode on (shift+tab to cycle)',
].join('\n');

function claudeDismiss(panes: string[]): Promise<string[][]> {
  const { sent, tmux } = makeFakeTmux(panes);
  return watchStartup({ tmux } as never, 'sess', ClaudeProvider).then(() => sent);
}

describe('watchStartup (ClaudeProvider specs)', () => {
  test('trust prompt: moves off the "No, exit" default before confirming', async () => {
    expect(await claudeDismiss([TRUST_ON_NO, CLAUDE_MAIN_UI])).toEqual([['Down', 'Enter']]);
  });

  test('trust prompt with the cursor already on Yes: confirms in place', async () => {
    // Reachable when a retry lands after Down moved the selection. Sending
    // Down again here would walk back onto "No, exit" and kill the worker.
    expect(await claudeDismiss([TRUST_ON_YES, CLAUDE_MAIN_UI])).toEqual([['Enter']]);
  });

  test('external CLAUDE.md imports prompt is dismissed on its safe default', async () => {
    expect(await claudeDismiss([EXTERNAL_IMPORTS, CLAUDE_MAIN_UI])).toEqual([['Enter']]);
  });

  test('already-trusted cwd sends nothing', async () => {
    expect(await claudeDismiss([CLAUDE_MAIN_UI])).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Swallowed keystrokes. A TUI that has rendered its dialog but is not yet
// accepting input drops the first keypress. Firing once and moving on leaves
// the worker parked on the dialog until the wait deadline — observed against
// the real binary, where the worker sat on the trust prompt indefinitely.
// ---------------------------------------------------------------------------

function makeSwallowingTmux(dialogPane: string, readyPane: string, swallow: number) {
  const sent: string[][] = [];
  return {
    sent,
    tmux: {
      capturePane: async (): Promise<string> => (sent.length > swallow ? readyPane : dialogPane),
      sendKeys: async (_name: string, keys: readonly string[]): Promise<void> => {
        sent.push([...keys]);
      },
      // The worker is up throughout; a dead pane ends the loop early.
      paneState: async () => ({ exists: true, dead: false }),
    },
  };
}

describe('watchStartup (swallowed keystrokes)', () => {
  test('re-sends while the dialog is still on the pane', async () => {
    const { sent, tmux } = makeSwallowingTmux(TRUST_ON_NO, CLAUDE_MAIN_UI, 1);

    await watchStartup({ tmux } as never, 'sess', ClaudeProvider);

    expect(sent.length).toBeGreaterThan(1);
    expect(sent.every((k) => k.join() === 'Down,Enter')).toBe(true);
  });

  test('gives up rather than typing forever at a dialog that never clears', async () => {
    // Guard, not a spec: retrying is what makes unbounded key-spam into a live
    // agent possible, so the bound is the thing that must not regress.
    const { sent, tmux } = makeSwallowingTmux(TRUST_ON_NO, CLAUDE_MAIN_UI, Number.MAX_SAFE_INTEGER);

    await watchStartup({ tmux } as never, 'sess', ClaudeProvider, {}, 4_000);

    expect(sent.length).toBeLessThanOrEqual(3);
  }, 10_000);
});

describe('watchStartup and a tmux that misses a call', () => {
  // One missed answer ended the watch: the trust dialog stayed up, and the first
  // prompt answered it.
  test('goes on watching, and still answers the dialog', async () => {
    const { sent, tmux } = makeFakeTmux([
      '  Hooks need review\n› 1. Review hooks\n  2. Trust all and continue',
      '>_ OpenAI Codex (v0.154.0)\nImplement {feature}',
    ]);
    const { capturePane } = tmux;
    let calls = 0;
    tmux.capturePane = async (...args) => {
      calls += 1;
      if (calls === 1) throw new Error('tmux did not answer within 5s');
      return await capturePane(...args);
    };
    await watchStartup({ tmux } as never, 'sess', CodexProvider);
    expect(sent).toEqual([['Down', 'Enter']]);
  });
});
