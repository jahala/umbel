import { describe, expect, test } from 'bun:test';
import { readdirSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { execute } from '../../src/adapters/exec.ts';
import { eventPath } from '../../src/adapters/state/index.ts';
import { bench } from '../support/bench.ts';
import { MAIN, startUmbel, umbel } from '../support/cli.ts';
import { FAKE, fakeEnv, namedInEnv, spawnWorker } from '../support/fakes.ts';
import { until } from '../support/until.ts';

const at = bench();

// A caller whose shell holds the fake's settings.
const caller = (extra: Record<string, string> = {}): Record<string, string> => ({
  ...at.env,
  UMBEL_CLAUDE_BIN: FAKE.claude,
  ...fakeEnv('claude', at),
  ...extra,
});
const rowOf = (table: string, name: string): string | undefined =>
  table.split('\n').find((line) => line.includes(name));
describe('cli', () => {
  test('--help exits 0 with usage text', async () => {
    const r = await umbel(['--help']);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('umbel');
    expect(r.stdout).toContain('spawn');
  });

  test('-h exits 0 with usage text', async () => {
    const r = await umbel(['-h']);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('umbel');
  });

  test('--version exits 0', async () => {
    const r = await umbel(['--version']);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/umbel \d/);
  });

  test('unknown verb exits 2', async () => {
    const r = await umbel(['bogus-verb']);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('unknown verb');
  });

  test('bare invocation exits 2 and shows help', async () => {
    const r = await umbel([]);
    expect(r.code).toBe(2);
    expect(r.stdout).toContain('umbel');
  });

  // actions/diff are real verbs (route to their operations), NOT unknown.
  // Missing <name> is a usage error (exit 2 with a verb-specific message),
  // distinct from the "unknown verb" path.
  test('actions is a known verb (requires <name>, not "unknown verb")', async () => {
    const r = await umbel(['actions']);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('actions: <name> is required');
    expect(r.stderr).not.toContain('unknown verb');
  });

  test('diff is a known verb (requires <name>, not "unknown verb")', async () => {
    const r = await umbel(['diff']);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('diff: <name> is required');
    expect(r.stderr).not.toContain('unknown verb');
  });

  test('--help lists the actions and diff verbs', async () => {
    const r = await umbel(['--help']);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('actions');
    expect(r.stdout).toContain('diff');
  });

  test('-p "hi" with fake-claude outputs response and exits 0', async () => {
    const env = caller();
    const r = await umbel(['-p', 'hi', '--cwd', at.cwd, ...namedInEnv(env)], env);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('Response to: hi');
  });

  test('spawn + ls + kill lifecycle', async () => {
    const env = caller();
    const spawned = await umbel(
      ['spawn', '--name', 'worker', '--cwd', at.cwd, ...namedInEnv(env)],
      env,
    );
    expect(spawned.code).toBe(0);
    expect(spawned.stdout).toContain('worker');

    const listed = await umbel(['ls'], env);
    expect(listed.code).toBe(0);
    expect(listed.stdout).toContain('worker');

    // The tmux session goes, the directory stays as a tombstone.
    expect((await umbel(['kill', 'worker'], env)).code).toBe(0);

    // A tombstone is not live, so it is left out by default, and named with --all.
    const live = await umbel(['ls'], env);
    expect(live.code).toBe(0);
    expect(live.stdout).not.toContain('worker');
    const all = await umbel(['ls', '--all'], env);
    expect(all.code).toBe(0);
    expect(rowOf(all.stdout, 'worker')).toContain('dead');

    expect((await umbel(['kill', 'worker', '--purge'], env)).code).toBe(0);
    const purged = await umbel(['ls', '--all'], env);
    expect(purged.code).toBe(0);
    expect(purged.stdout).not.toContain('worker');
  });

  // CREATED was printed as UTC with no zone, so a reader could not tell it from
  // their own clock (umbel#69). The table is read by a person: local time and
  // its offset. JSON keeps the epoch, so a machine never has to parse a zone.
  test('ls prints CREATED in local time with its offset', async () => {
    // UTC+5, so a UTC stamp and a local one differ by five hours on the clock.
    const { name, env } = await spawnWorker(at, { env: { TZ: 'Etc/GMT-5' } });

    const json = await umbel(['ls', '--json'], env);
    expect(json.code).toBe(0);
    const entries = JSON.parse(json.stdout) as Array<{ name: string; createdAt: number }>;
    const createdAt = entries.find((e) => e.name === name)?.createdAt;
    expect(createdAt).toBeNumber();

    // The same instant, written as a person in UTC+5 reads it.
    const shifted = new Date((createdAt ?? 0) + 5 * 3600_000)
      .toISOString()
      .replace('T', ' ')
      .slice(0, 19);

    const table = await umbel(['ls'], env);
    expect(rowOf(table.stdout, name)).toContain(`${shifted} +0500`);
  });

  // MODEL was the spawn's --model and nothing else, so every worker that took
  // its provider's default showed `—`, which reads as a failed spawn
  // (umbel#69). The spawn's flag wins; otherwise the table shows the model the
  // provider reports for itself.
  test('ls shows the spawn --model, else the model the provider reports', async () => {
    const { env } = await spawnWorker(at, { name: 'asked', flags: ['--model', 'sonnet'] });
    expect(rowOf((await umbel(['ls'], env)).stdout, 'asked')).toContain('sonnet');

    await spawnWorker(at, { name: 'default' });
    // What claude's statusline writes on every launch: the model, no limits.
    await writeFile(
      eventPath('default', 'quota', at.env),
      JSON.stringify({ model: { id: 'claude-opus-5-5', display_name: 'Opus' } }),
    );
    expect(rowOf((await umbel(['ls'], env)).stdout, 'default')).toContain('claude-opus-5-5');
  });
  // They went on working, and spending, after the person had given up.
  test('Ctrl-C on -p and on run ends the workers they started', async () => {
    const env = caller({ FAKE_CLAUDE_DELAY: '60000' });
    const fake = Object.keys(env).filter((name) => name.startsWith('FAKE_'));
    const file = join(at.root, 'slow.yaml');
    const workerEnv = JSON.stringify(Object.fromEntries(fake.map((k) => [k, { fromEnv: k }])));
    await writeFile(
      file,
      `workers:\n  slow: { cwd: '.', env: ${workerEnv} }\nsteps:\n  - { run: slow, prompt: hi }\n`,
    );
    const states = async (): Promise<string[]> =>
      (JSON.parse((await umbel(['ls', '--json'], env)).stdout) as Array<{ state: string }>).map(
        (entry) => entry.state,
      );
    for (const args of [
      ['-p', 'hi', '--cwd', at.cwd, ...namedInEnv(env)],
      ['run', file],
    ]) {
      const proc = startUmbel(args, env);
      await until('the worker is busy', async () => (await states()).includes('busy'));
      proc.kill('SIGINT');
      expect(await proc.exited).toBe(130);
      expect(await states()).toEqual([]);
    }
  });

  test('run ends with the code of the wait that failed', async () => {
    const file = join(at.root, 'late.yaml');
    await writeFile(
      file,
      "workers:\n  slow: { cwd: '.', env: { FAKE_CLAUDE_DELAY: '60000' } }\n" +
        'steps:\n  - { run: slow, prompt: hi, wait: { any: [stop, { timeout: 1s }] } }\n',
    );
    const r = await umbel(['run', file], caller());
    expect(r.stderr).toContain("workflow failed at step 'slow'");
    expect(r.code).toBe(124);
  });
  test('-p --output-format json reports an error as JSON', async () => {
    const r = await umbel(['-p', 'hi', '--resume', 'nobody', '--output-format', 'json'], at.env);
    expect(r.code).toBe(1);
    expect(JSON.parse(r.stderr)).toMatchObject({ error: 'SessionNotFoundError' });
  });

  test('host refuses what an action does not take', async () => {
    for (const args of [
      ['ls', 'box'],
      ['ls', '--force'],
      ['add', 'box', '--json', '--command', 'true'],
      ['rm', 'box', '--command', 'true'],
    ]) {
      const r = await umbel(['host', ...args], at.env);
      expect(r.stderr).toContain(`host ${args[0]}`);
      expect(r.code).toBe(2);
    }
  });

  // `umbel run` started its workflow with no environment, so the run and its
  // workers went under ~/.umbel whatever UMBEL_STATE said.
  test('run keeps its workflow under UMBEL_STATE', async () => {
    const file = join(at.root, 'wf.yaml');
    await writeFile(
      file,
      [
        'workers:',
        '  w:',
        `    cwd: ${join(at.root, 'no-such-dir')}`,
        'steps:',
        '  - run: w',
        '    prompt: hi',
        '',
      ].join('\n'),
    );
    const r = await umbel(['run', file], at.env);
    expect(r.code).toBe(2);
    expect(readdirSync(join(at.state, 'workflows'))).toHaveLength(1);
  });

  // A pipe holds 64 KB. What is left when umbel ends used to be thrown away.
  test('a long answer reaches a reader that is slower than umbel', async () => {
    const file = join(at.root, 'long.json');
    const long = JSON.stringify('one plain line\n'.repeat(100_000));
    await writeFile(file, long);
    const slow = `bun run '${MAIN}' redact < '${file}' | { sleep 1; cat; }`;
    const { stdout, stderr } = await execute(['bash', '-c', slow]);
    expect(stderr).toBe('');
    expect(stdout.length).toBe(long.length + 1);
  });
});
