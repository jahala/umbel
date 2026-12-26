import { describe, expect, test } from 'bun:test';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { killSession } from '../../src/adapters/tmux.ts';
import { SessionDeadError, SessionNotFoundError } from '../../src/core/errors.ts';
import { defaultDeps } from '../../src/operations/deps.ts';
import { send } from '../../src/operations/send/send.ts';
import { transcriptPath } from '../../src/operations/transcript.ts';
import { bench } from '../support/bench.ts';
import { CLAUDE_BOX } from '../support/claude-screen.ts';
import { withEnv } from '../support/cli.ts';
import { spawnFake } from '../support/fakes.ts';
import { bareSession } from '../support/session.ts';
import { pathWithTmux } from '../support/tmux.ts';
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

describe('two sends at once', () => {
  // Typed together they arrived as one text, and both sends said theirs was taken.
  test('the worker gets two prompts', async () => {
    await spawnFake(at, { name });
    await Promise.all([type('first prompt'), type('second prompt')]);
    expect((await promptsTaken(2)).sort()).toEqual(['first prompt', 'second prompt']);
  });
});
