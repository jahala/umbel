import { describe, expect, test } from 'bun:test';
import { bench } from '../support/bench.ts';
import { sendFrom, umbel } from '../support/cli.ts';
import { type FakeWorker, spawnWorker } from '../support/fakes.ts';
import { until } from '../support/until.ts';

/**
 * A worker that asks for permission, driven the way umbel's own instructions
 * say: wait reports `input`, the caller answers with send, then waits again.
 *
 * On Claude Code 2.1.358 the answer landed and the command ran, while send
 * exited 1 after 11 s: an answer starts no turn, and send insisted on one. A
 * caller that trusts the exit code gave up on a healthy worker.
 */
const at = bench();

const askingWorker = (tools = 'Bash', extra: Record<string, string> = {}): Promise<FakeWorker> =>
  spawnWorker(at, { fake: { FAKE_CLAUDE_ASK: tools, ...extra } });

const stateOf = async (w: FakeWorker): Promise<string | undefined> => {
  const out = await umbel(['status', '--json', w.name], w.env);
  return (JSON.parse(out.stdout) as Array<{ state: string }>)[0]?.state;
};

const paneOf = async (w: FakeWorker): Promise<string> =>
  (await umbel(['capture', w.name], w.env)).stdout;

describe('a worker that asks for permission', () => {
  test('wait reports it, send answers it, and the turn reaches its stop', async () => {
    const w = await askingWorker();
    const since = await sendFrom(w.name, 'make a file', w.env);

    const asked = await umbel(['wait', '--json', w.name, '--timeout', '20s'], w.env);
    expect(JSON.parse(asked.stdout)).toMatchObject({ reason: 'input', inputReason: 'permission' });

    const answered = await umbel(['send', '--json', w.name, '1'], w.env);
    expect(answered).toMatchObject({ code: 0, stderr: '' });

    const done = await umbel(
      ['wait', '--json', w.name, '--since', String(since), '--timeout', '20s'],
      w.env,
    );
    expect(JSON.parse(done.stdout)).toMatchObject({ reason: 'stop' });
  });

  // The prompt can be raised before the caller gets round to waiting. It is
  // still unanswered, so the wait says so at once instead of at its deadline.
  test('a prompt raised before the wait starts is reported, once', async () => {
    const w = await askingWorker();
    await umbel(['send', w.name, 'make a file'], w.env);
    await until('the worker asks', async () => (await stateOf(w)) === 'input');

    const first = await umbel(['wait', '--json', w.name, '--timeout', '10s'], w.env);
    expect(JSON.parse(first.stdout)).toMatchObject({ reason: 'input', inputReason: 'permission' });

    // Reported once. A caller whose person answers in the pane waits again and
    // must not be told about the same prompt forever.
    // Nor by claude's own reminder, which comes when nobody has answered.
    const second = await umbel(['wait', '--json', w.name, '--timeout', '3s'], w.env);
    expect(JSON.parse(second.stdout)).toMatchObject({ reason: 'timeout' });
  });

  test('an answered worker reads busy, not waiting for input', async () => {
    const w = await askingWorker();
    await umbel(['send', w.name, 'make a file'], w.env);
    await umbel(['wait', w.name, '--timeout', '20s'], w.env);
    await umbel(['send', w.name, '1'], w.env);
    expect(await stateOf(w)).not.toBe('input');
  });

  // claude queues its dialogs: the next one is up the moment the last is
  // answered. send typed an Enter after the answer, and that approved a command
  // nobody had seen (real 2.1.358, 2026-12-23).
  test('an answer answers one dialog and leaves the next one asking', async () => {
    const w = await askingWorker('Bash,Write');
    const wait = async () =>
      JSON.parse((await umbel(['wait', '--json', w.name, '--timeout', '20s'], w.env)).stdout);
    await umbel(['send', w.name, 'make a file'], w.env);
    expect(await wait()).toMatchObject({ reason: 'input', inputReason: 'permission' });

    await umbel(['send', w.name, '1'], w.env);
    const next = await wait();
    expect(next).toMatchObject({ reason: 'input', inputReason: 'permission' });
    expect(next.message).toContain('Write');
    const pane = await paneOf(w);
    expect(pane).toContain('Bash answered: 1');
    expect(pane).not.toContain('Write answered');
  });

  // The dialog ignores words, and the Enter after them takes the highlighted
  // option: "no, do not" would approve the command.
  test('words are refused while a dialog of options is up, and nothing is typed', async () => {
    const w = await askingWorker();
    await umbel(['send', w.name, 'make a file'], w.env);
    await umbel(['wait', w.name, '--timeout', '20s'], w.env);

    const refused = await umbel(['send', w.name, 'no, do not'], w.env);
    expect(refused.code).toBe(2);
    expect(refused.stderr).toContain("must be one option's number");
    const pane = await paneOf(w);
    expect(pane).not.toContain('answered');
  });

  test('a permission prompt says what it is for', async () => {
    const w = await askingWorker();
    await umbel(['send', w.name, 'make a file'], w.env);
    const asked = await umbel(['wait', '--json', w.name, '--timeout', '20s'], w.env);
    expect(JSON.parse(asked.stdout)).toMatchObject({
      inputReason: 'permission',
      message: 'Bash: touch a-file',
    });
  });

  // The report can come before the dialog is on the screen.
  test('an answer sent before the dialog has painted still answers it', async () => {
    const w = await askingWorker('Bash,Write', { FAKE_CLAUDE_DIALOG_MS: '2000' });
    await umbel(['send', w.name, 'make a file'], w.env);
    await umbel(['wait', w.name, '--timeout', '20s'], w.env);
    expect(await umbel(['send', w.name, '1'], w.env)).toMatchObject({ code: 0, stderr: '' });
    await umbel(['wait', w.name, '--timeout', '20s'], w.env);
    // Typed as text it would come with an Enter, which the next dialog takes. That
    // one is reminded of only once it has stood unanswered.
    const pane = await until('the next dialog stands unanswered', async () => {
      const seen = await paneOf(w);
      return /Write (command|answered)[\s\S]*(reminded|answered)/.test(seen) && seen;
    });
    expect(pane).toContain('Bash answered: 1');
    expect(pane).not.toContain('Write answered');
  });
});
