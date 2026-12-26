import { describe, expect, test } from 'bun:test';
import { eventMtime } from '../../src/adapters/state/index.ts';
import { bench } from '../support/bench.ts';
import { sendFrom, umbel } from '../support/cli.ts';
import { spawnWorker } from '../support/fakes.ts';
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
