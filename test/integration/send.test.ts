import { afterEach, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { killSession } from '../../src/adapters/tmux.ts';
import { SessionDeadError, SessionNotFoundError } from '../../src/core/errors.ts';
import { defaultDeps } from '../../src/operations/deps.ts';
import { send } from '../../src/operations/send/send.ts';
import { spawn } from '../../src/operations/spawn/spawn.ts';
import { transcriptPath } from '../../src/operations/transcript.ts';
import { CLAUDE_BOX } from '../support/claude-screen.ts';
import { bareSession } from '../support/session.ts';

// ---------------------------------------------------------------------------
// Test isolation
// ---------------------------------------------------------------------------

const RUN_ID = randomBytes(4).toString('hex');

let tmpDir = '';
let projectsDir = '';

async function setup(): Promise<Record<string, string | undefined>> {
  tmpDir = await mkdtemp(join(tmpdir(), 'umbel-send-test-'));
  projectsDir = join(tmpDir, 'projects');
  return { UMBEL_STATE: tmpDir };
}

function sessionName(suffix: string): string {
  return `t${RUN_ID}${suffix}`;
}

const CREATED: string[] = [];

afterEach(async () => {
  await Promise.all(CREATED.splice(0).map((n) => killSession(n).catch(() => undefined)));
  if (tmpDir) {
    await rm(tmpDir, { recursive: true, force: true });
    tmpDir = '';
    projectsDir = '';
  }
});

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

function makeSpawnOpts(
  env: Record<string, string | undefined>,
  cwd: string,
  extra?: Partial<Parameters<typeof spawn>[0]>,
): Parameters<typeof spawn>[0] {
  const encodedCwd = cwd.replace(/[^a-zA-Z0-9]/g, '-');
  const jsonlDir = join(projectsDir, encodedCwd);
  return {
    cwd,
    bin: join(import.meta.dir, '../fixtures/fake-claude.sh'),
    env: {
      ...env,
      FAKE_CLAUDE_JSONL_DIR: jsonlDir,
      FAKE_CLAUDE_HOOK: join(tmpDir, 'hooks', 'stop.sh'),
    },
    ...extra,
  };
}

// ---------------------------------------------------------------------------
// send after spawn
// ---------------------------------------------------------------------------

describe('send — basic', () => {
  test('returns sinceMtime (a number)', async () => {
    const env = await setup();
    const { session } = await spawn(makeSpawnOpts(env, '/tmp'));
    CREATED.push(session.name);

    const result = await send({ name: session.name, prompt: 'hello', env });
    expect(typeof result.sinceMtime).toBe('number');
  });

  test('sinceMtime is 0 when stop has never fired before first send', async () => {
    const env = await setup();
    // Spawn a new session — events/stop doesn't exist yet
    const { session } = await spawn(makeSpawnOpts(env, '/tmp'));
    CREATED.push(session.name);

    const result = await send({ name: session.name, prompt: 'hello', env });
    // sinceMtime should be 0 since events/stop didn't exist before send
    expect(result.sinceMtime).toBe(0);
  });

  test('multi-line prompt does not throw', async () => {
    const env = await setup();
    const { session } = await spawn(makeSpawnOpts(env, '/tmp'));
    CREATED.push(session.name);

    await expect(
      send({ name: session.name, prompt: 'line one\nline two', env }),
    ).resolves.toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// send — error cases
// ---------------------------------------------------------------------------

describe('send — errors', () => {
  test('throws SessionNotFoundError for non-existent session', async () => {
    const env = await setup();
    await expect(
      send({ name: sessionName('notfound'), prompt: 'hello', env }),
    ).rejects.toBeInstanceOf(SessionNotFoundError);
  });

  test('throws SessionDeadError when tmux session is gone', async () => {
    const env = await setup();
    const { session } = await spawn(makeSpawnOpts(env, '/tmp'));
    CREATED.push(session.name);

    // Kill the tmux session externally, leaving meta.json intact
    await killSession(session.name);

    await expect(send({ name: session.name, prompt: 'hello', env })).rejects.toBeInstanceOf(
      SessionDeadError,
    );
  });
});

describe('send: a worker that dies on the prompt', () => {
  // Without a look at the pane, send waits out its ten seconds and reports that the
  // prompt started no turn, of a worker that is gone.
  test('is reported dead, with how it ended', async () => {
    const env = await setup();
    const bin = join(tmpDir, 'dies-on-a-prompt');
    await writeFile(bin, `#!/bin/bash\necho '${CLAUDE_BOX}'\nread -r _\nexit 7\n`, { mode: 0o755 });
    const { session } = await spawn({ cwd: '/tmp', bin, env });
    CREATED.push(session.name);

    const failed = await send({ name: session.name, prompt: 'hello', env }).catch((err) => err);

    expect(failed).toBeInstanceOf(SessionDeadError);
    expect(failed.message).toContain('exited with status 7');
  }, 30_000);
});

describe('send: the Enter that submits', () => {
  // While they start up, these TUIs drop an Enter that comes right behind the text,
  // and the prompt sits unsent (umbel#77, umbel#121). Timed where tmux gets the
  // commands: a busy machine can only make that gap longer.
  test.each(['claude', 'codex', 'gemini'] as const)(
    'gives %s time to take the text in',
    async (provider) => {
      const env = await setup();
      const name = sessionName(provider);
      CREATED.push(name);
      await bareSession(name, env, ['cat'], { provider });
      const path = process.env.PATH ?? '';
      // Notes when each tmux command was last given, in a file of its name.
      await writeFile(
        join(tmpDir, 'tmux'),
        `#!/bin/bash\n: > "${tmpDir}/at-$3"\nPATH="${path}" exec tmux "$@"\n`,
        { mode: 0o755 },
      );
      process.env.PATH = `${tmpDir}:${path}`;
      try {
        await send({ name, prompt: 'hello', env });
      } finally {
        process.env.PATH = path;
      }
      const at = async (command: string): Promise<number> =>
        (await stat(join(tmpDir, `at-${command}`))).mtimeMs;

      expect((await at('send-keys')) - (await at('paste-buffer'))).toBeGreaterThanOrEqual(750);
    },
  );
});

describe('two sends at once', () => {
  // Typed together they arrived as one text, and both sends said theirs was taken.
  test('the worker gets two prompts', async () => {
    const env = await setup();
    const { session } = await spawn(makeSpawnOpts(env, '/tmp'));
    CREATED.push(session.name);
    const { name } = session;

    await Promise.all(
      ['first prompt', 'second prompt'].map((prompt) => send({ name, prompt, env })),
    );

    const answered = async (): Promise<string[]> => {
      const path = await transcriptPath(name, defaultDeps, env);
      const lines = (await readFile(path, 'utf8')).trim().split('\n');
      return lines.flatMap((line) => {
        const entry = JSON.parse(line);
        return entry.type === 'human' ? [entry.message.content[0].text] : [];
      });
    };
    while ((await answered()).length < 2) await Bun.sleep(50);
    expect((await answered()).sort()).toEqual(['first prompt', 'second prompt']);
  }, 60_000);
});
