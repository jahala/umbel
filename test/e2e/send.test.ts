import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { eventMtime } from '../../src/adapters/state/index.ts';
import { bench } from '../support/bench.ts';
import { sendFrom, turn, umbel } from '../support/cli.ts';
import { type FakeWorker, FIXTURES, spawnWorker } from '../support/fakes.ts';
import { withMcpProcess } from '../support/mcp.ts';

// umbel#74: a conductor reported that every umbel_send over MCP returned
// {"sinceMtime":0}, even after completed turns. send snapshots the mtime of
// events/stop before typing; 0 means "the file did not exist yet", which is
// correct only before a worker's first stop. These tests pin both halves
// through the CLI and the MCP face: the first send of a fresh worker returns 0,
// and the next send after a turn completed returns the stop file's mtime, the
// exact baseline wait needs for race-free stop detection.

const at = bench();

describe('send sinceMtime — 0 before the first stop, the stop file afterwards', () => {
  test('CLI: the second send returns the stop file mtime', async () => {
    const w = await spawnWorker(at);
    expect(await sendFrom(w.name, 'first turn', w.env)).toBe(0);
    const waited = await umbel(['wait', '--json', '--since', '0', w.name], w.env);
    expect(waited.code).toBe(0);
    expect(JSON.parse(waited.stdout)).toMatchObject({ reason: 'stop' });

    const completedStop = await eventMtime(w.name, 'stop', at.env);
    expect(completedStop).toBeGreaterThan(0);
    expect(await sendFrom(w.name, 'second turn', w.env)).toBe(completedStop);
  });

  test('MCP: the second umbel_send returns the stop file mtime', async () => {
    const { name, env } = await spawnWorker(at);
    await withMcpProcess(env, async (client) => {
      const call = async (tool: string, args: Record<string, unknown>) => {
        const { content } = await client.callTool({ name: tool, arguments: { name, ...args } });
        return JSON.parse((content as Array<{ text: string }>)[0]?.text ?? '');
      };
      expect(await call('umbel_send', { prompt: 'first turn' })).toMatchObject({ sinceMtime: 0 });
      expect(await call('umbel_wait', { sinceMtime: 0, timeout: '30s' })).toMatchObject({
        reason: 'stop',
      });

      const completedStop = await eventMtime(name, 'stop', at.env);
      expect(completedStop).toBeGreaterThan(0);
      expect(await call('umbel_send', { prompt: 'second turn' })).toMatchObject({
        sinceMtime: completedStop,
      });
    });
  });
});

/**
 * claude can open a notice of its own over the first prompt: "Autocompact now
 * defaults to 400k tokens". The prompt waits behind it until it closes, nobody is
 * there to close it, and the send failed without a word about why (umbel#206).
 */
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
