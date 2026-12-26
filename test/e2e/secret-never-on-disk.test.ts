/**
 * A worker that reads a .env file or prints a token puts it in its output. The
 * CLI's own transcript belongs to the CLI. What umbel writes down of that output
 * must never hold the secret (umbel#82, jahala/plotplot contracts/redaction.md).
 *
 * Each test has a worker show a made-up key, then reads every file umbel wrote.
 */
import { describe, expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { eventsDir } from '../../src/adapters/state/index.ts';
import { bench } from '../support/bench.ts';
import { turn, umbel } from '../support/cli.ts';
import { FAKE, spawnWorker } from '../support/fakes.ts';
import { filesWithTheSecret, PLANTED_SECRET } from '../support/secret.ts';

const at = bench();

describe('a secret a worker shows', () => {
  test('is not in the last screen kept of it', async () => {
    const w = await spawnWorker(at);
    expect(await turn(w.name, `print the key ${PLANTED_SECRET} and stop`, w.env)).toMatchObject({
      code: 0,
    });
    // The key is on the screen, so the record of that screen is what is tested.
    expect((await umbel(['capture', w.name], w.env)).stdout).toContain('sk-ant-');
    expect(await umbel(['kill', w.name], w.env)).toMatchObject({ code: 0 });

    const dead = await readFile(join(eventsDir(w.name, at.env), 'dead'), 'utf8');
    expect(dead).toContain('[REDACTED]');
    expect(await filesWithTheSecret(at.state)).toEqual([]);
  });

  test('is not in the record of what a permission prompt asks', async () => {
    const w = await spawnWorker(at, {
      fake: {
        FAKE_CLAUDE_ASK: 'Bash',
        FAKE_CLAUDE_ASK_COMMAND: `curl -H "x-api-key: ${PLANTED_SECRET}" https://api.test`,
      },
    });
    const asked = await turn(w.name, 'call the api', w.env);
    expect(asked.code).toBe(126);
    // The caller still reads what the worker wants to do.
    expect(JSON.parse(asked.stdout)).toMatchObject({
      message: 'Bash: curl -H "x-api-key: [REDACTED]" https://api.test',
    });
    expect(await filesWithTheSecret(at.state)).toEqual([]);
  });

  test('is not in the transcript umbel keeps for agy', async () => {
    const w = await spawnWorker(at, { provider: 'agy' });
    expect(await turn(w.name, `the key is ${PLANTED_SECRET}`, w.env)).toMatchObject({ code: 0 });
    expect((await umbel(['read', w.name], w.env)).stdout.trim()).toBe(
      'fake agy reply: the key is [REDACTED]',
    );
    expect(await filesWithTheSecret(at.state)).toEqual([]);
  });

  test('is not in the files a workflow leaves', async () => {
    const file = join(at.cwd, 'flow.yaml');
    await writeFile(
      file,
      [
        'workers:',
        `  one: { provider: agy, cwd: ${at.cwd} }`,
        `  two: { provider: agy, cwd: ${at.cwd} }`,
        'steps:',
        '  - run: one',
        `    prompt: the key is ${PLANTED_SECRET}`,
        '    outputs: { answer: assistant_last_message }',
        '  - run: two',
        '    needs: [one]',
        '    prompt: pass on {{ steps.one.outputs.answer }}',
        '    outputs: { answer: assistant_last_message }',
        '',
      ].join('\n'),
    );
    expect(await umbel(['run', file], { ...at.env, UMBEL_CLAUDE_BIN: FAKE.agy })).toMatchObject({
      code: 0,
    });
    expect(await filesWithTheSecret(at.state)).toEqual([]);
  });
});
