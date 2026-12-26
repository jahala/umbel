import { describe, expect, test } from 'bun:test';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { CodexProvider } from '../../src/core/providers/codex.ts';
import { bench } from '../support/bench.ts';
import { turn, umbel } from '../support/cli.ts';
import { linesOf, spawnWorker } from '../support/fakes.ts';

// The prompt lands, or the send fails (jahala/umbel#77), as a conductor sees it
// through the CLI. codex 0.154.0 keeps building its screen after the banner and
// can raise the trust dialog late, so spawn must return only once that dialog is
// answered and the idle prompt line has settled. A worker that swallows the
// submitting Enter still runs its turn; one that never takes the paste makes
// send exit 1 naming the pending input, rather than a wait that never ends.

const at = bench();

const spawnCodex = async (fake: Record<string, string> = {}) => {
  const stdinLog = join(at.root, 'stdin.log');
  const worker = await spawnWorker(at, {
    provider: 'codex',
    // The startup recorded from 0.154.0.
    fake: { FAKE_CODEX_STARTUP: '0154', FAKE_CODEX_STDIN_LOG: stdinLog, ...fake },
  });
  return { ...worker, stdinLog, spawnedAt: Date.now() };
};

describe('umbel spawn/send with codex — the prompt lands, or the send fails', () => {
  test('spawn against the recorded 0.154.0 startup returns after the trust dialog is answered and the prompt line settled', async () => {
    const w = await spawnCodex();

    // The only thing typed into the worker so far is the Enter answering the
    // trust dialog, and spawn returned a full settle window after it.
    expect(await linesOf(w.stdinLog)).toEqual(['']);
    const answeredAt = (await stat(w.stdinLog)).mtimeMs;
    const settleMs = CodexProvider.readySettleMs ?? 0;
    expect(settleMs).toBeGreaterThan(0);
    expect(w.spawnedAt - answeredAt).toBeGreaterThanOrEqual(settleMs);

    const pane = await umbel(['capture', w.name], w.env);
    expect(pane.code).toBe(0);
    expect(pane.stdout).not.toMatch(/trust the contents of this directory/i);
    expect(pane.stdout).toMatch(/› Ask Codex to do anything/);

    const waited = await turn(w.name, 'go', w.env);
    expect(waited.code).toBe(0);
    expect(JSON.parse(waited.stdout)).toMatchObject({ reason: 'stop' });
    expect(await linesOf(w.stdinLog)).toEqual(['', 'go']);
  });

  test('send on a worker that swallows the first Enter exits 0 and wait reaches stop', async () => {
    const w = await spawnCodex({ FAKE_CODEX_SWALLOW_ENTERS: '1' });

    const waited = await turn(w.name, 'go', w.env);
    expect(waited.code).toBe(0);
    expect(JSON.parse(waited.stdout)).toMatchObject({ reason: 'stop' });
  });

  test('send on a worker that never takes the paste exits 1 naming the pending input', async () => {
    const w = await spawnCodex({ FAKE_CODEX_SWALLOW_ENTERS: '99' });
    const prompt = 'summarise the repository';

    const sent = await umbel(['send', w.name, prompt], w.env);

    expect(sent.code).toBe(1);
    expect(sent.stdout).toBe('');
    expect(sent.stderr).toContain(w.name);
    expect(sent.stderr).toContain(`[Pasted Content ${prompt.length} chars]`);
  });
});
