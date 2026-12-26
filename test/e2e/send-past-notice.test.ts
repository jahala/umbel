/**
 * claude can open a notice of its own over the first prompt: "Autocompact now
 * defaults to 400k tokens". The prompt waits behind it until it closes, nobody is
 * there to close it, and the send failed without a word about why (umbel#206).
 */
import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { bench } from '../support/bench.ts';
import { turn, umbel } from '../support/cli.ts';
import { type FakeWorker, FIXTURES, spawnWorker } from '../support/fakes.ts';

const at = bench();
const NOTICE = join(FIXTURES, 'notice/claude-2.1.358-autocompact.txt');

const workerWithNotice = (extra: Record<string, string> = {}): Promise<FakeWorker> =>
  spawnWorker(at, { fake: { FAKE_CLAUDE_NOTICE: NOTICE, ...extra } });
describe('a notice claude opens over the first prompt', () => {
  test('is closed without a choice, and the prompt goes in', async () => {
    const { name, env } = await workerWithNotice();
    expect(await turn(name, 'say hello', env)).toMatchObject({ code: 0 });
    expect((await umbel(['read', name], env)).stdout).toContain('say hello');
  });

  test('that stays open fails the send with what is on the screen', async () => {
    const { name, env } = await workerWithNotice({ FAKE_CLAUDE_NOTICE_STUCK: '1' });
    const sent = await umbel(['send', name, 'say hello'], env);
    expect(sent.code).toBe(1);
    expect(sent.stderr).toContain('no turn began');
    expect(sent.stderr).toContain('Autocompact now defaults to 400k tokens');
  });
});
