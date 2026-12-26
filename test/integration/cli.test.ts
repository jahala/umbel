import { describe, expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { eventPath } from '../../src/adapters/state/index.ts';
import { WAIT_EXIT_CODES } from '../../src/core/wait-reasons.ts';
import { send } from '../../src/operations/send/send.ts';
import { waitFor } from '../../src/operations/wait/wait.ts';
import { bench } from '../support/bench.ts';
import { type Run, umbelHere } from '../support/cli.ts';
import { FAKE, fakeProgram, linesOf, spawnFake } from '../support/fakes.ts';
import { bareSession, recordedSession } from '../support/session.ts';

// The command line in this process: how it reads its arguments, what each verb
// prints, and the code it exits with.
const at = bench();
const name = 'worker';
const cli = (...args: string[]): Promise<Run> => umbelHere(args, at.env);

describe('cli — help and version', () => {
  test.each(['--help', '-h'])('%s exits 0 with usage text including verb names', async (flag) => {
    const { code, stdout } = await cli(flag);
    expect(code).toBe(0);
    for (const word of ['umbel', 'spawn', 'send', 'wait', 'actions', 'diff']) {
      expect(stdout).toContain(word);
    }
  });

  test('--help gives the exit codes of wait', async () => {
    const { stdout } = await cli('--help');
    for (const [reason, code] of Object.entries(WAIT_EXIT_CODES)) {
      if (code !== 0) expect(stdout).toMatch(new RegExp(`^\\s*${code}\\s+.*\\b${reason}\\b`, 'im'));
    }
  });

  test('spawn --help prints spawn flags, not the global usage, and exits 0', async () => {
    const { code, stdout } = await cli('spawn', '--help');
    expect(code).toBe(0);
    for (const part of ['umbel spawn', '--provider', '--unattended']) {
      expect(stdout).toContain(part);
    }
    expect(stdout).not.toContain('Verbs:');
  });

  test('kill -h prints kill flags and its exit codes', async () => {
    const { code, stdout } = await cli('kill', '-h');
    expect(code).toBe(0);
    for (const part of ['--dry-run', '--prefix', 'Exit codes:']) expect(stdout).toContain(part);
  });

  test('a verb help page runs no verb', async () => {
    // prune would sweep state if it ran; --help must answer before dispatch.
    const { code, stdout } = await cli('prune', '--help');
    expect(code).toBe(0);
    expect(stdout).toContain('--older-than');
    expect(stdout).not.toContain('removed');
  });

  test('an unknown verb with --help falls back to the global usage', async () => {
    const { code, stdout } = await cli('bogus', '--help');
    expect(code).toBe(0);
    expect(stdout).toContain('Verbs:');
  });

  test('--version exits 0 with version string', async () => {
    const { code, stdout } = await cli('--version');
    expect(code).toBe(0);
    expect(stdout).toMatch(/umbel \d/);
  });

  test('bare invocation (no args) exits 2 and shows help', async () => {
    const { code, stdout } = await cli();
    expect(code).toBe(2);
    expect(stdout).toContain('umbel');
  });
});

describe('cli — arguments', () => {
  test('unknown verb exits 2 and mentions the bad name', async () => {
    const { code, stderr } = await cli('bogus-verb-xyz');
    expect(code).toBe(2);
    expect(stderr).toContain("unknown verb 'bogus-verb-xyz'");
  });

  test('what follows -- is no flag', async () => {
    const { code, stderr } = await cli('--', '--bogus');
    expect(code).toBe(2);
    expect(stderr).toContain("unknown verb '--bogus'");
  });

  test.each([
    ['--key=value', ['--name=INVALID NAME!']],
    ['--key value', ['--name', 'INVALID NAME!']],
  ])('a value given as %s is read', async (_form, flags) => {
    const { code, stderr } = await cli('spawn', ...flags);
    expect(code).toBe(2);
    expect(stderr).toContain('name');
  });

  test.each(['send', 'wait', 'kill', 'read', 'capture', 'logs', 'run', 'actions', 'diff'])(
    '%s without a name exits 2',
    async (verb) => {
      const { code, stderr } = await cli(verb);
      expect(code).toBe(2);
      expect(stderr).toContain(`${verb}:`);
    },
  );

  test.each([
    [['--until', 'file'], '--file'],
    [['--until', 'pattern'], '--pattern'],
    [['--until', 'bogus'], 'bogus'],
    [['--until', 'pattern', '--pattern', '('], 'not a valid regular expression'],
    [['--timeout', 'soon'], 'soon'],
    [['--since', 'yesterday'], '--since'],
    [['--untill', 'stop'], '--untill'],
    [['another'], 'another'],
  ])('wait NAME %j exits 2 and names what it cannot use', async (flags, named) => {
    const { code, stderr } = await cli('wait', 'somesession', ...flags);
    expect(code).toBe(2);
    expect(stderr).toContain(named);
  });

  // --json takes no value: it once took the name that follows it, and `status` then
  // listed every worker and exited 0.
  test.each([
    [['send', 'nobody', 'hello']],
    [['send', '--json', 'nobody', 'hello']],
    [['status', 'nobody']],
    [['status', '--json', 'nobody']],
  ])('%j of a worker that does not exist exits 1 and names it', async (args) => {
    const { code, stderr } = await cli(...args);
    expect(code).toBe(1);
    expect(stderr).toContain('nobody');
  });
});

describe('cli — spawn', () => {
  test('spawn --name valid exits 0 and prints session name', async () => {
    const spawned = await umbelHere(['spawn', '--name', name, '--cwd', at.cwd], {
      ...at.env,
      UMBEL_CLAUDE_BIN: FAKE.claude,
    });
    expect(spawned).toMatchObject({ code: 0, stdout: `spawned: ${name}\n` });
  });
});

describe('cli — wait timeout', () => {
  test('wait --until file --timeout 200ms times out and exits 124', async () => {
    await bareSession(name, at.env);
    const never = join(at.root, 'will-never-exist.txt');
    const { code } = await cli(
      ...['wait', name, '--until', 'file', '--file', never, '--timeout', '200ms'],
    );
    expect(code).toBe(124);
  });
});

describe('cli — status and ls', () => {
  test('status NAME for existing session shows session row', async () => {
    await bareSession(name, at.env);
    const { code, stdout } = await cli('status', name);
    expect(code).toBe(0);
    expect(stdout).toContain(name);
  });

  test('status --json prints a parseable JSON array with needsInput', async () => {
    await bareSession(name, at.env);
    const { code, stdout } = await cli('status', name, '--json');
    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toEqual([expect.objectContaining({ name, needsInput: false })]);
  });

  test.each(['status', 'ls'])('%s with no name lists every live session', async (verb) => {
    for (const each of ['one', 'two']) await bareSession(each, at.env);
    const { code, stdout } = await cli(verb);
    expect(code).toBe(0);
    for (const each of ['one', 'two']) expect(stdout).toContain(each);
  });
});

describe('cli — read, capture and logs', () => {
  test('read session with JSONL outputs last assistant message', async () => {
    const { env } = at;
    await spawnFake(at, { name });
    const { sinceMtime } = await send({ name, prompt: 'hello read', env });
    await waitFor({ name, sinceMtime, timeoutMs: 30_000, env });

    const { code, stdout } = await cli('read', name);
    expect(code).toBe(0);
    expect(stdout).toContain('Response to: hello read');
  });

  test('capture prints the screen of the worker', async () => {
    await spawnFake(at, { name });
    const { code, stdout } = await cli('capture', name, '--lines', '10');
    expect(code).toBe(0);
    // The input box, which spawn waited for.
    expect(stdout).toContain('❯');
  });

  test('logs prints the event log', async () => {
    await recordedSession(name, at.env);
    const log = '1700000000000 turn-start\n1700000001000 stop\n';
    await writeFile(eventPath(name, 'log', at.env), log);
    expect(await cli('logs', name)).toMatchObject({ code: 0, stdout: log });
  });
});

// Runs the command line with the fake claude under it. `run` and `-p` start their
// own workers, and hand them no setting of a fake.
async function onFake(args: string[], argv?: string): Promise<Run> {
  const env = { ...at.env, UMBEL_CLAUDE_BIN: await fakeProgram(at, 'claude') };
  const told = argv === undefined ? [] : ['--env', `FAKE_CLAUDE_ARGV=${argv}`];
  return await umbelHere([...args, ...told], env);
}

describe('cli — run', () => {
  test('run exits 0 when every step finished, and with the code of the failure when one did not', async () => {
    const file = join(at.root, 'one-step.yaml');
    const runs = async (prompt: string): Promise<Run> => {
      await writeFile(
        file,
        `workers: { w: { cwd: . } }\nsteps: [{ run: w, prompt: '${prompt}', outputs: { a: assistant_last_message } }]\n`,
      );
      return await onFake(['run', file]);
    };
    expect((await runs('hello')).code).toBe(0);
    const failed = await runs('{{ env.UMBEL_TEST_UNSET }}');
    expect(failed.code).toBe(2);
    expect(failed.stderr).toContain('UMBEL_TEST_UNSET is not set');
  });
});

describe('cli — -p mode', () => {
  const ask = ['-p', 'hello'];

  test('answers on stdout, as text or as json', async () => {
    const text = await onFake([...ask, '--cwd', at.cwd]);
    expect(text).toMatchObject({ code: 0, stderr: '' });
    expect(text.stdout).toContain('Response to: hello');

    const json = await onFake([...ask, '--cwd', at.cwd, '--output-format', 'json']);
    const answer = JSON.parse(json.stdout) as { text: string; sessionName: string };
    expect(answer.text).toContain('Response to: hello');
    expect(answer.sessionName).toMatch(/^anon-/);
  });

  // It once dropped all but the model and the tools, so an unattended prompt
  // waited on a permission nobody was there to give.
  test('launches its worker with every option spawn takes', async () => {
    const launchedWith = async (...flags: string[]): Promise<string> => {
      const argv = join(at.root, 'argv');
      expect((await onFake([...ask, '--cwd', at.cwd, ...flags], argv)).code).toBe(0);
      return (await linesOf(argv)).join(' ');
    };
    const argv = await launchedWith(
      ...['--unattended', '--model', 'opus', '--allowed-tools', 'Read'],
    );
    expect(argv).toContain('"defaultMode":"bypassPermissions"');
    expect(argv).toContain('--model opus');
    expect(argv).toContain('"allow":["Read"]');
    expect(await launchedWith('--permission-mode', 'plan')).toContain('plan');

    const elsewhere = await onFake([...ask, '--host', 'nowhere']);
    expect(elsewhere.code).toBe(2);
    expect(elsewhere.stderr).toContain('nowhere');
  });

  test('-p with TTY stdin and no prompt exits 2', async () => {
    const { isTTY } = process.stdin;
    process.stdin.isTTY = true;
    try {
      const { code, stderr } = await cli('-p');
      expect(code).toBe(2);
      expect(stderr).toContain('no prompt');
    } finally {
      process.stdin.isTTY = isTTY;
    }
  });
});
