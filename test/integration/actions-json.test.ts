/**
 * `umbel actions --json` — machine-readable ActionManifest egress.
 *
 * The text digest is for LLM orchestrators; --json is for code callers (the
 * pleach conductor assembles WorkerResult.filesTouched from it). Drives the
 * real CLI as a subprocess with the fake-claude fixture.
 */
import { describe, expect, test } from 'bun:test';
import { bench } from '../support/bench.ts';
import { turn, umbel } from '../support/cli.ts';
import { spawnWorker } from '../support/fakes.ts';

const at = bench();

describe('actions --json', () => {
  test('emits the ActionManifest as a single JSON object on stdout', async () => {
    const { name, env } = await spawnWorker(at);
    expect((await turn(name, 'manifest please', env)).code).toBe(0);

    const r = await umbel(['actions', '--json', name], env);
    expect(r.code).toBe(0);
    const manifest = JSON.parse(r.stdout);
    expect(manifest).toEqual({
      toolsUsed: expect.any(Object),
      filesRead: [],
      filesEdited: [],
      filesWritten: [],
      bashCommands: [],
      errors: [],
      finalMessage: expect.stringContaining('manifest please'),
      turnCount: 1,
    });
    // stdout is ONLY the JSON object
    expect(r.stdout.trim()).toBe(JSON.stringify(manifest));
  });

  test('missing session exits non-zero (no JSON error envelope)', async () => {
    const r = await umbel(['actions', '--json', 'nobody'], at.env);
    expect(r.code).not.toBe(0);
    expect(r.stdout.trim()).toBe('');
  });
});
