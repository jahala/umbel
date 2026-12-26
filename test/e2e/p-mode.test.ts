import { describe, expect, test } from 'bun:test';
import { eventMtime, listSessionNames, readDead } from '../../src/adapters/state/index.ts';
import { runP } from '../../src/operations/run/p-mode.ts';
import { bench } from '../support/bench.ts';
import { fakeOpts } from '../support/fakes.ts';
import { hasSession, listSessions } from '../support/tmux.ts';
import { until } from '../support/until.ts';

const at = bench();

type POpts = Parameters<typeof runP>[0];
const asked = ({ env, ...extra }: Partial<POpts> = {}): POpts => ({
  prompt: 'hello',
  ...fakeOpts(at, { env }),
  ...extra,
});

describe('p-mode', () => {
  // The option is a promise about the worker that answers, and one started
  // without it was never held to it (umbel#92).
  // It answered from the session there was, in another folder or by another CLI,
  // and exited 0.
  test('continues a session only as it was started', async () => {
    const name = 'worker';
    await runP(asked({ name, model: 'sonnet' }));
    for (const [other, flag] of [
      [{ cwd: at.root }, '--cwd'],
      [{ provider: 'codex' }, '--provider'],
      [{ model: 'opus' }, '--model'],
      [{ unattended: true }, '--unattended'],
      [{ allowedTools: 'Read' }, '--allowed-tools'],
      [{ permissionMode: 'plan' }, '--permission-mode'],
    ] as const) {
      await expect(runP(asked({ name, ...other }))).rejects.toThrow(flag);
    }
    // The same call again goes through, and so does one that asks for nothing.
    const again = await runP(asked({ name, model: 'sonnet', prompt: 'again' }));
    expect(again.text).toContain('Response to: again');
    const bare = await runP({ prompt: 'bare', resume: name, env: at.env });
    expect(bare.text).toContain('Response to: bare');
  });

  test('--read-only starts a read-only worker, and refuses to continue one that is not', async () => {
    const writer = 'writer';
    const reader = 'reader';
    await runP(asked({ name: writer }));
    await expect(runP(asked({ name: writer, readOnly: true }))).rejects.toThrow(
      /started without --read-only/,
    );
    for (const prompt of ['first', 'second']) {
      const { text } = await runP(asked({ name: reader, readOnly: true, prompt }));
      expect(text).toContain(`Response to: ${prompt}`);
    }
  });

  test('--clean refuses to continue a session that was started without it', async () => {
    const usual = 'usual';
    const clean = 'clean';
    await runP(asked({ name: usual }));
    await expect(runP(asked({ name: usual, clean: true }))).rejects.toThrow(
      /started without --clean/,
    );
    for (const prompt of ['first', 'second']) {
      const { text } = await runP(asked({ name: clean, clean: true, prompt }));
      expect(text).toContain(`Response to: ${prompt}`);
    }
  });

  test('one-shot anonymous: returns response and kills session', async () => {
    const opts = asked({ prompt: 'hi' });

    const result = await runP(opts);

    expect(result.text).toContain('Response to: hi');
    expect(result.sessionName).toBeTruthy();
    // Anonymous session should be dead after runP returns
    // (we check tmux — it should be gone)
    const alive = await hasSession(result.sessionName);
    expect(alive).toBe(false);
  });

  test('--name foo persists session after runP', async () => {
    const name = 'worker';

    const opts = asked({ prompt: 'hello', name });
    const result = await runP(opts);

    expect(result.text).toContain('Response to: hello');
    expect(result.sessionName).toBe(name);

    const alive = await hasSession(name);
    expect(alive).toBe(true);
  });

  test('--name foo second call reuses existing session (no second spawn)', async () => {
    const name = 'worker';

    // First call: creates the named session
    const opts1 = asked({ prompt: 'first', name });
    const result1 = await runP(opts1);
    expect(result1.sessionName).toBe(name);

    // Second call: session already exists — should reuse, not spawn again
    const opts2 = asked({ prompt: 'second', name });
    const result2 = await runP(opts2);
    expect(result2.sessionName).toBe(name);
    expect(result2.text).toContain('Response to: second');

    // Verify only one tmux session exists with this name
    const sessions = await listSessions();
    const matching = sessions.filter((s) => s === name);
    expect(matching.length).toBe(1);
  });

  test('--resume reuses existing session', async () => {
    const name = 'worker';

    // First call creates named session
    const opts1 = asked({ prompt: 'first', name });
    await runP(opts1);

    // Second call resumes it
    const opts2 = asked({ prompt: 'second', resume: name });
    const result2 = await runP(opts2);

    expect(result2.text).toContain('Response to: second');
    expect(result2.sessionName).toBe(name);
  });

  test('multi-line prompt works', async () => {
    const opts = asked({ prompt: 'line1\nline2\nline3' });

    const result = await runP(opts);
    // fake-claude reads multi-line input line-by-line, producing N turns for
    // N lines. wait returns on the first Stop hook fire. Verify the transcript
    // file contains turn 1's response — that's deterministic. (parseTranscript
    // reading "Thinking..." from a started-but-incomplete turn 2 in result.text
    // is a fake-claude artifact, not a production issue: real claude treats
    // bracketed-paste multi-line as a single turn.)
    expect(result.text).toContain('Response to: line');
  });

  test('timeout throws TurnFailedError', async () => {
    const opts = asked({ timeoutMs: 50, env: { FAKE_CLAUDE_DELAY: '60000' } });
    await expect(runP(opts)).rejects.toMatchObject({ name: 'TurnFailedError', reason: 'timeout' });
  });

  test('worker that dies mid-turn throws TurnFailedError', async () => {
    // It dies half a second into its turn, with no stop hook. runP must say so,
    // and not hang until the (generous) timeout.
    const opts = asked({
      prompt: 'will crash',
      workerEnv: { FAKE_CLAUDE_DIE_MS: '500' },
      timeoutMs: 30_000,
    });

    await expect(runP(opts)).rejects.toMatchObject({ name: 'TurnFailedError', reason: 'dead' });
  });

  // Nobody was given the session's name, so its record is all that says why.
  test('a failure keeps the record of its worker, and an answer does not', async () => {
    await runP(asked());
    expect(await listSessionNames(at.env)).toEqual([]);

    const dying = { FAKE_CLAUDE_DIE_MS: '200', FAKE_CLAUDE_EXIT_CODE: '7' };
    await expect(runP(asked({ workerEnv: dying }))).rejects.toThrow();

    const [name] = await listSessionNames(at.env);
    expect(name).toStartWith('anon-');
    expect(await readDead(name ?? '', at.env)).toMatchObject({
      exitCode: 7,
      paneSnapshot: expect.stringContaining('dying now'),
    });
  });

  test('AbortSignal cancels wait and throws TurnFailedError', async () => {
    const ac = new AbortController();
    const name = 'slow';
    const env = { FAKE_CLAUDE_DELAY: '60000' };
    const answer = runP(asked({ name, signal: ac.signal, env })).catch((err: unknown) => err);
    await until('the turn has begun', () => eventMtime(name, 'turn-start', at.env));
    ac.abort();

    expect(await answer).toMatchObject({ name: 'TurnFailedError', reason: 'aborted' });
  });
});
