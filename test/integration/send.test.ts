import { describe, expect, test } from 'bun:test';
import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { killSession } from '../../src/adapters/tmux.ts';
import { SessionDeadError, SessionNotFoundError } from '../../src/core/errors.ts';
import { defaultDeps } from '../../src/operations/deps.ts';
import { send } from '../../src/operations/send/send.ts';
import { transcriptPath } from '../../src/operations/transcript.ts';
import { waitFor } from '../../src/operations/wait/wait.ts';
import { bench } from '../support/bench.ts';
import { CLAUDE_BOX } from '../support/claude-screen.ts';
import { umbelHere, withEnv } from '../support/cli.ts';
import { linesOf, spawnFake } from '../support/fakes.ts';
import { bareSession } from '../support/session.ts';
import { hasSession, pathWithTmux } from '../support/tmux.ts';
import { until } from '../support/until.ts';

const at = bench();
const name = 'worker';
const type = (prompt: string) => send({ name, prompt, env: at.env });

describe('send — basic', () => {
  test('sinceMtime is 0 when stop has never fired before first send', async () => {
    await spawnFake(at, { name });
    expect((await type('hello')).sinceMtime).toBe(0);
  });

  test('every line of a prompt arrives', async () => {
    await spawnFake(at, { name });
    await type('line one\nline two');
    expect(await promptsTaken(2)).toEqual(['line one', 'line two']);
  });
});

describe('send — errors', () => {
  test('throws SessionNotFoundError for non-existent session', async () => {
    await expect(type('hello')).rejects.toBeInstanceOf(SessionNotFoundError);
  });

  test('throws SessionDeadError when tmux session is gone', async () => {
    await spawnFake(at, { name });
    await killSession(name);
    await expect(type('hello')).rejects.toBeInstanceOf(SessionDeadError);
  });

  // Without a look at the pane, send waits out its ten seconds and reports that the
  // prompt started no turn, of a worker that is gone.
  test('a worker that dies on the prompt is reported dead, with how it ended', async () => {
    const bin = join(at.root, 'dies-on-a-prompt');
    await writeFile(bin, `#!/bin/bash\necho '${CLAUDE_BOX}'\nread -r _\nexit 7\n`, { mode: 0o755 });
    await spawnFake(at, { name, bin });
    const failed = await type('hello').catch((err) => err);
    expect(failed).toBeInstanceOf(SessionDeadError);
    expect(failed.message).toContain('exited with status 7');
  });
});

describe('send: the Enter that submits', () => {
  // While they start up, these TUIs drop an Enter that comes right behind the text,
  // and the prompt sits unsent (umbel#77, umbel#121). Timed where tmux gets the
  // commands: a busy machine can only make that gap longer.
  test.each(['claude', 'codex', 'gemini'] as const)(
    'gives %s time to take the text in',
    async (provider) => {
      await bareSession(name, at.env, ['cat'], { provider });
      // Notes when each tmux command was last given, in a file of its name.
      const PATH = await pathWithTmux(at, `: > "${at.root}/at-$3"\nreal "$@"`);
      await withEnv({ PATH }, () => type('hello'));
      const given = async (command: string): Promise<number> =>
        (await stat(join(at.root, `at-${command}`))).mtimeMs;
      expect((await given('send-keys')) - (await given('paste-buffer'))).toBeGreaterThanOrEqual(
        750,
      );
    },
  );
});

// The prompts in the worker's own transcript, once there are this many.
const promptsTaken = (count: number): Promise<string[]> =>
  until(`${count} prompts in the transcript`, async () => {
    const lines = (await readFile(await transcriptPath(name, defaultDeps, at.env), 'utf8')).trim();
    const prompts = lines.split('\n').flatMap((line) => {
      const entry = JSON.parse(line);
      return entry.type === 'human' ? [entry.message.content[0].text as string] : [];
    });
    return prompts.length >= count ? prompts : undefined;
  });

// codex can hold a submitted prompt as `[Pasted Content N chars]` in its input box and
// ignore the Enter that should take it (umbel#77). send sees it still pending and
// presses Enter again, a bounded number of times.
describe('send: a prompt that stays in the input box', () => {
  const PROMPT = 'summarise the repository';
  const PENDING_LINE = `[Pasted Content ${PROMPT.length} chars]`;
  // The one that submits, and the three more that send allows itself.
  const ENTERS = 4;
  const spawnCodex = (swallowed: number) =>
    spawnFake(at, {
      name,
      provider: 'codex',
      env: {
        FAKE_CODEX_SWALLOW_ENTERS: String(swallowed),
        FAKE_CODEX_STDIN_LOG: join(at.root, 'typed'),
      },
    });
  const typed = (): Promise<string[]> => linesOf(join(at.root, 'typed'));
  const rollout = async (): Promise<string> => {
    const [file = ''] = await readdir(join(at.root, 'transcripts'));
    return await readFile(join(at.root, 'transcripts', file), 'utf8');
  };

  test.each([
    ['swallows the first Enter gets one more', 1, [PROMPT, '']],
    ['takes the first Enter gets no other', 0, [PROMPT]],
  ])('a codex that %s, and its turn runs', async (_, swallowed, expected) => {
    await spawnCodex(swallowed);
    const { sinceMtime } = await type(PROMPT);
    const result = await waitFor({ name, sinceMtime, env: at.env, timeoutMs: 30_000 });
    expect(result).toMatchObject({ stopped: true, reason: 'stop' });
    expect(await typed()).toEqual(expected);
    expect(await rollout()).toContain('user_message');
  });

  // The caller sees the stuck prompt, and the worker is left for it to look at or kill.
  // Returning as if a turn had begun left it to wait out its limit.
  test('one that never takes it fails the send with the pane, and types nothing more', async () => {
    await spawnCodex(99);
    expect(await type(PROMPT).catch((err) => err)).toMatchObject({
      name: 'SendNotSubmittedError',
      sessionName: name,
      enters: ENTERS,
      paneSnapshot: expect.stringContaining(PENDING_LINE),
    });

    // Time in which one more key would reach the fake.
    await Bun.sleep(1_500);
    expect(await typed()).toEqual([PROMPT, ...Array(ENTERS - 1).fill('')]);
    expect(await rollout()).not.toContain('user_message');
    expect(await hasSession(name)).toBe(true);
  });

  test('umbel send then exits 1, with the pending line and the Enters in one line', async () => {
    await spawnCodex(99);
    const { code, stdout, stderr } = await umbelHere(['send', name, PROMPT], at.env);
    expect({ code, stdout }).toEqual({ code: 1, stdout: '' });
    expect(stderr.trimEnd().split('\n')).toHaveLength(1);
    for (const part of [name, PENDING_LINE, String(ENTERS)]) expect(stderr).toContain(part);
    expect(await hasSession(name)).toBe(true);
  });
});

describe('two sends at once', () => {
  // Typed together they arrived as one text, and both sends said theirs was taken.
  test('the worker gets two prompts', async () => {
    await spawnFake(at, { name });
    await Promise.all([type('first prompt'), type('second prompt')]);
    expect((await promptsTaken(2)).sort()).toEqual(['first prompt', 'second prompt']);
  });
});
