// umbel's tools as an MCP client calls them, in this process: the real server,
// real tmux, a fake claude and a temporary state root.

import { afterEach, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eventPath } from '../../src/adapters/state/index.ts';
import { killSession } from '../../src/adapters/tmux.ts';
import type { StatusEntry } from '../../src/operations/views/status.ts';
import { mcpClient, mcpTools } from '../support/mcp.ts';
import { bareSession, hookedTranscript, recordedSession } from '../support/session.ts';
import { hasSession } from '../support/tmux.ts';

// ---------------------------------------------------------------------------
// Test isolation
// ---------------------------------------------------------------------------

const RUN_ID = randomBytes(4).toString('hex');
let tmpDir = '';
let projectsDir = '';

function sessionName(suffix: string): string {
  return `t${RUN_ID}${suffix}`;
}

const CREATED: string[] = [];

async function setup(): Promise<Record<string, string | undefined>> {
  tmpDir = await mkdtemp(join(tmpdir(), 'umbel-mcp-inproc-'));
  projectsDir = join(tmpDir, 'projects');
  return { UMBEL_STATE: tmpDir };
}

afterEach(async () => {
  await Promise.all(CREATED.splice(0).map((n) => killSession(n).catch(() => undefined)));
  if (tmpDir) {
    await rm(tmpDir, { recursive: true, force: true });
    tmpDir = '';
    projectsDir = '';
  }
});

// ---------------------------------------------------------------------------
// Helper: build MCP tool opts with injected deps pointing at tmp projectsDir
// ---------------------------------------------------------------------------

function makeToolOpts(
  env: Record<string, string | undefined>,
  cwd: string,
): Parameters<typeof mcpTools>[0] {
  const encodedCwd = cwd.replace(/[^a-zA-Z0-9]/g, '-');
  const jsonlDir = join(projectsDir, encodedCwd);

  return {
    env: {
      ...env,
      FAKE_CLAUDE_JSONL_DIR: jsonlDir,
      FAKE_CLAUDE_HOOK: join(tmpDir, 'hooks', 'stop.sh'),
    },
  };
}

// ---------------------------------------------------------------------------
// umbel_spawn
// ---------------------------------------------------------------------------

describe('umbel_spawn', () => {
  test('refuses a name that is not one', async () => {
    const env = await setup();

    const tools = await mcpTools({
      ...makeToolOpts(env, tmpDir),
    });

    await expect(
      tools.umbel_spawn({ name: 'INVALID NAME WITH SPACES', cwd: tmpDir }),
    ).rejects.toThrow('at name');
  });
});

describe('umbel_spawn: the worker is the one that was asked for', () => {
  // The tool takes no binary, so the fakes stand on the worker's PATH under the
  // names of the real CLIs. Both, so that no mistake here can start a real one.
  async function spawnTool(
    asked: Record<string, unknown>,
  ): Promise<{ entry: StatusEntry; argv: string }> {
    // A read-only worker is refused a directory that holds umbel's own state.
    const env = { ...(await setup()), UMBEL_STATE: join(tmpDir, 'state') };
    const name = sessionName('asked');
    CREATED.push(name);
    const work = join(tmpDir, 'work');
    const bin = join(tmpDir, 'bin');
    const argvFile = join(tmpDir, 'argv');
    await Promise.all([mkdir(work), mkdir(bin)]);
    for (const cli of ['claude', 'codex']) {
      const fake = join(import.meta.dir, `../fixtures/fake-${cli}.sh`);
      await writeFile(
        join(bin, cli),
        `#!/bin/bash\nprintf '%s\\n' ${cli} "$@" > '${argvFile}'\nexec '${fake}' "$@"\n`,
        { mode: 0o755 },
      );
    }

    const tools = await mcpTools(makeToolOpts(env, work));
    const { content } = await tools.umbel_spawn({
      name,
      cwd: work,
      env: { PATH: `${bin}:${process.env.PATH}` },
      ...asked,
    });

    expect(JSON.parse(content[0]?.text ?? '')).toEqual({ name });
    const [entry] = JSON.parse((await tools.umbel_status({ name })).content[0]?.text ?? '');
    return { entry, argv: await readFile(argvFile, 'utf8') };
  }

  test('read-only, unattended, clean and on its model', async () => {
    const { entry, argv } = await spawnTool({
      readOnly: true,
      unattended: true,
      clean: true,
      model: 'sonnet',
    });

    expect(entry).toMatchObject({ alive: true, unattended: true, clean: true, model: 'sonnet' });
    // Only a worker that is held to read-only has one.
    expect(entry.scratch).toBeString();
    expect(argv).toStartWith('claude\n');
    expect(argv).toContain('--model\nsonnet\n');
    expect(argv).toContain('"defaultMode":"bypassPermissions"');
    expect(argv).toContain('--strict-mcp-config\n');
  });

  test('by the provider it names', async () => {
    const { entry, argv } = await spawnTool({ provider: 'codex' });
    expect(entry).toMatchObject({ alive: true, provider: 'codex' });
    expect(argv).toStartWith('codex\n');
  });
});

// ---------------------------------------------------------------------------
// umbel_send
// ---------------------------------------------------------------------------

describe('umbel_send', () => {
  test('send to non-existent session propagates error', async () => {
    const env = await setup();
    const tools = await mcpTools(makeToolOpts(env, tmpDir));

    await expect(tools.umbel_send({ name: `bogus-${RUN_ID}`, prompt: 'hello' })).rejects.toThrow(
      'Session not found',
    );
  });
});

// ---------------------------------------------------------------------------
// umbel_status
// ---------------------------------------------------------------------------

describe('umbel_status', () => {
  test('status with no name returns array (empty when no sessions)', async () => {
    const env = await setup();
    const tools = await mcpTools(makeToolOpts(env, tmpDir));

    const result = await tools.umbel_status();
    expect(JSON.parse(result.content[0]?.text ?? 'null')).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// umbel_status, with no name
// ---------------------------------------------------------------------------

describe('umbel_status with no name', () => {
  // The MCP face is where the fleet listing broke: 278 tombstones in one
  // 130,325-character result, over the client's limit (umbel#70).
  test('live sessions only by default, every session with all', async () => {
    const env = await setup();
    const fakeBin = join(import.meta.dir, '../fixtures/fake-claude.sh');
    const encodedCwd = tmpDir.replace(/[^a-zA-Z0-9]/g, '-');
    const jsonlDir = join(projectsDir, encodedCwd);
    const { spawn: spawnSession } = await import('../../src/operations/spawn/spawn.ts');
    const { kill } = await import('../../src/operations/cleanup/kill.ts');

    const spawnOpts = (name: string): Parameters<typeof spawnSession>[0] => ({
      name,
      cwd: tmpDir,
      bin: fakeBin,
      env: {
        ...env,
        FAKE_CLAUDE_JSONL_DIR: jsonlDir,
        FAKE_CLAUDE_HOOK: join(tmpDir, 'hooks', 'stop.sh'),
      },
    });
    const live = sessionName('lvm');
    const gone = sessionName('gnm');
    CREATED.push(live, gone);
    await spawnSession(spawnOpts(live));
    await spawnSession(spawnOpts(gone));
    await kill({ name: gone, env });

    const tools = await mcpTools(makeToolOpts(env, tmpDir));

    const listed = JSON.parse((await tools.umbel_status()).content[0]?.text ?? '[]') as Array<{
      name: string;
    }>;
    const listedNames = listed.map((e) => e.name);
    expect(listedNames).toContain(live);
    expect(listedNames).not.toContain(gone);

    const every = JSON.parse(
      (await tools.umbel_status({ all: true })).content[0]?.text ?? '[]',
    ) as Array<{ name: string; alive: boolean }>;
    expect(every.map((e) => e.name)).toContain(gone);
    expect(every.find((e) => e.name === gone)?.alive).toBe(false);

    // A named status answers for a dead session too.
    const named = JSON.parse(
      (await tools.umbel_status({ name: gone })).content[0]?.text ?? '[]',
    ) as Array<{ name: string; alive: boolean }>;
    expect(named[0]?.name).toBe(gone);
    expect(named[0]?.alive).toBe(false);

    await kill({ name: gone, purge: true, env });
  }, 60_000);

  test('repo keeps only the sessions of that repository', async () => {
    const env = await setup();
    const fakeBin = join(import.meta.dir, '../fixtures/fake-claude.sh');
    const { spawn: spawnSession } = await import('../../src/operations/spawn/spawn.ts');
    const { run } = await import('../../src/adapters/exec.ts');

    // A repository with a linked worktree, and a directory outside any.
    const repo = join(tmpDir, 'repo');
    const worktree = join(tmpDir, 'repo-wt');
    const plain = join(tmpDir, 'plain');
    await mkdir(plain, { recursive: true });
    await run(['git', 'init', '-q', repo]);
    await run([
      'git',
      '-C',
      repo,
      '-c',
      'user.email=umbel@example.invalid',
      '-c',
      'user.name=umbel',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'init',
    ]);
    await run(['git', '-C', repo, 'worktree', 'add', '-q', '--detach', worktree]);

    const spawnOpts = (name: string, cwd: string): Parameters<typeof spawnSession>[0] => ({
      name,
      cwd,
      bin: fakeBin,
      env: {
        ...env,
        FAKE_CLAUDE_JSONL_DIR: join(projectsDir, 'jsonl'),
        FAKE_CLAUDE_HOOK: join(tmpDir, 'hooks', 'stop.sh'),
      },
    });
    const inRepo = sessionName('rpo');
    const offGit = sessionName('off');
    CREATED.push(inRepo, offGit);
    await spawnSession(spawnOpts(inRepo, repo));
    await spawnSession(spawnOpts(offGit, plain));

    const tools = await mcpTools(makeToolOpts(env, tmpDir));
    const listed = JSON.parse(
      (await tools.umbel_status({ repo: worktree })).content[0]?.text ?? '[]',
    ) as Array<{ name: string; repo: string | null }>;
    expect(listed.map((e) => e.name)).toEqual([inRepo]);
    // The filter compares the main worktree, not the worktree the worker runs in.
    expect(listed[0]?.repo).toBe(await realpath(repo));
  }, 60_000);
});

// ---------------------------------------------------------------------------
// umbel_read
// ---------------------------------------------------------------------------

describe('umbel_read', () => {
  test('a worker that has not answered yet is an error, never an empty answer', async () => {
    const env = await setup();
    const name = sessionName('readnull');
    await recordedSession(name, env);
    const tools = await mcpTools(makeToolOpts(env, tmpDir));
    await expect(tools.umbel_read({ name })).rejects.toThrow('has not answered');
  });

  // A client shown structured content may show that alone, and once it held the
  // usage and no answer (umbel#183).
  test('the answer is in the text and in structuredContent, beside the turn usage', async () => {
    const env = await setup();
    const name = sessionName('readusage');
    await recordedSession(name, env);
    const prompt = JSON.stringify({
      type: 'user',
      message: { role: 'user', content: [{ type: 'text', text: 'go' }] },
    });
    const answer = JSON.stringify({
      type: 'assistant',
      message: {
        id: 'm-usage',
        role: 'assistant',
        model: 'fake-model',
        content: [{ type: 'text', text: 'Token usage answer.' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 11, output_tokens: 3 },
      },
    });
    await hookedTranscript(name, env, `${prompt}\n${answer}\n`);

    const tools = await mcpTools(makeToolOpts(env, tmpDir));
    const result = await tools.umbel_read({ name });

    expect(result.content[0]?.text).toBe('Token usage answer.');
    expect(result.structuredContent).toEqual({
      text: 'Token usage answer.',
      usage: { inputTokens: 11, outputTokens: 3, model: 'fake-model' },
    });
  });
});

// ---------------------------------------------------------------------------
// umbel_read: the other views
// ---------------------------------------------------------------------------

describe('umbel_read views', () => {
  test('screen is the pane', async () => {
    const env = await setup();
    const name = sessionName('captest');

    await bareSession(name, env, ['sh', '-c', 'echo ON-THE-SCREEN; exec sleep 60']);
    CREATED.push(name);

    const tools = await mcpTools(makeToolOpts(env, tmpDir));
    const screen = async (): Promise<string> =>
      (await tools.umbel_read({ name, view: 'screen', lines: 10 })).content[0]?.text ?? '';
    for (let i = 0; i < 200 && (await screen()).trim() === ''; i++) await Bun.sleep(50);
    expect((await screen()).trim()).toBe('ON-THE-SCREEN');
  });

  test('actions is the digest, and diff is what changed between two turns', async () => {
    const env = await setup();
    const name = sessionName('views');
    await recordedSession(name, env);
    const turn = (prompt: string, id: string, answer: string): string =>
      [
        { type: 'user', message: { role: 'user', content: [{ type: 'text', text: prompt }] } },
        {
          type: 'assistant',
          message: {
            id,
            role: 'assistant',
            content: [{ type: 'text', text: answer }],
            stop_reason: 'end_turn',
          },
        },
      ]
        .map((entry) => `${JSON.stringify(entry)}\n`)
        .join('');
    await hookedTranscript(
      name,
      env,
      turn('one', 'm1', 'same\nold') + turn('two', 'm2', 'same\nnew'),
    );
    const tools = await mcpTools(makeToolOpts(env, tmpDir));
    const view = async (args: Record<string, unknown>): Promise<string> =>
      (await tools.umbel_read({ name, ...args })).content[0]?.text ?? '';

    expect(await view({ view: 'actions' })).toContain('Final message');
    const diff = await view({ view: 'diff' });
    expect(diff).toContain('-old');
    expect(diff).toContain('+new');
    expect(await view({ view: 'diff', from: -1, to: -1 })).not.toContain('+new');
  });

  // Ignoring it would answer something other than what was asked.
  test('a field of another view is refused', async () => {
    const env = await setup();
    const name = sessionName('mixed');
    await recordedSession(name, env);
    const tools = await mcpTools(makeToolOpts(env, tmpDir));
    await expect(tools.umbel_read({ name, lines: 5 })).rejects.toThrow('view=answer');
    const guessed = tools.umbel_read({ name, view: 'screen', tail: 5 });
    await expect(guessed).rejects.toThrow('view=screen takes name, lines');
    await expect(tools.umbel_read({ name, view: 'log', full: true })).rejects.toThrow('"full"');
  });

  test('log is empty before a hook fires, and an unknown session is an error', async () => {
    const env = await setup();
    const name = sessionName('logstest');
    await recordedSession(name, env);
    const tools = await mcpTools(makeToolOpts(env, tmpDir));
    expect((await tools.umbel_read({ name, view: 'log' })).content[0]?.text).toBe('');
    await expect(tools.umbel_read({ name: `${name}x`, view: 'log' })).rejects.toThrow(
      'Session not found',
    );
  });
});

// ---------------------------------------------------------------------------
// umbel_kill
// ---------------------------------------------------------------------------

describe('umbel_kill', () => {
  test('kill by name reports the session as killed', async () => {
    const env = await setup();
    const name = sessionName('killmcp');

    await bareSession(name, env);
    CREATED.push(name);

    const tools = await mcpTools(makeToolOpts(env, tmpDir));
    const result = await tools.umbel_kill({ names: [name], dryRun: false, purge: true });

    expect(JSON.parse(result.content[0]?.text ?? '')).toEqual([{ name, outcome: 'killed' }]);

    // Session should be gone from tmux
    const alive = await hasSession(name);
    expect(alive).toBe(false);

    // Remove from CREATED since already killed
    const idx = CREATED.indexOf(name);
    if (idx !== -1) CREATED.splice(idx, 1);
  });
});

// ---------------------------------------------------------------------------
// umbel_wait
// ---------------------------------------------------------------------------

describe('umbel_wait', () => {
  test('wait with already-aborted signal returns reason=aborted', async () => {
    const env = await setup();
    const name = sessionName('waitmcp');

    await bareSession(name, env);
    CREATED.push(name);

    const ac = new AbortController();
    ac.abort(); // Already aborted before calling wait

    const tools = await mcpTools({
      ...makeToolOpts(env, tmpDir),
      signal: ac.signal,
    });

    const result = await tools.umbel_wait({
      name,
      until: 'stop',
    });

    const parsed = JSON.parse(result.content[0]?.text ?? '{}') as { reason: string };
    expect(parsed.reason).toBe('aborted');
  });
  // umbel#98: umbel_wait took timeout, until, file and pattern in its schema and
  // passed none of them on, so a wait asked for 120s ran to the 30-minute
  // default. Each is given here to a worker that never stops.
  async function liveWorker(
    env: Record<string, string | undefined>,
    suffix: string,
    cmd: string[],
  ): Promise<string> {
    const name = sessionName(suffix);
    await bareSession(name, env, cmd);
    CREATED.push(name);
    return name;
  }

  const reasonOf = (result: { content: Array<{ text?: string }> }): string =>
    (JSON.parse(result.content[0]?.text ?? '{}') as { reason: string }).reason;

  test('a call the client cancels ends its wait, which reports nothing', async () => {
    const env = await setup();
    const name = await liveWorker(env, 'waitcancel', ['bash']);
    await writeFile(eventPath(name, 'sent', env), '');
    const client = await mcpClient(makeToolOpts(env, tmpDir));
    const cancel = new AbortController();
    const call = client.callTool({ name: 'umbel_wait', arguments: { name } }, undefined, {
      signal: cancel.signal,
    });
    call.catch(() => undefined);
    await Bun.sleep(300);
    cancel.abort();
    await expect(call).rejects.toThrow();

    await writeFile(
      eventPath(name, 'notification', env),
      `${JSON.stringify({ notification_type: 'permission_prompt', message: 'Allow Bash(ls)?' })}\n`,
    );
    await Bun.sleep(1_000);
    const tools = await mcpTools(makeToolOpts(env, tmpDir));
    expect(reasonOf(await tools.umbel_wait({ name, timeout: '2s' }))).toBe('input');
  });

  test('ends at the timeout it is given', async () => {
    const env = await setup();
    const name = await liveWorker(env, 'waitto', ['bash']);
    const tools = await mcpTools(makeToolOpts(env, tmpDir));

    const started = Date.now();
    const result = await tools.umbel_wait({ name, until: 'stop', timeout: '1s' });

    expect(reasonOf(result)).toBe('timeout');
    expect(Date.now() - started).toBeLessThan(5_000);
  }, 15_000);

  test('waits for the pattern it is given', async () => {
    const env = await setup();
    const name = await liveWorker(env, 'waitpat', [
      'bash',
      '-c',
      'sleep 0.3; echo READY-98; exec sleep 60',
    ]);
    const tools = await mcpTools(makeToolOpts(env, tmpDir));

    const result = await tools.umbel_wait({
      name,
      until: 'pattern',
      pattern: 'READY-98',
      timeout: '10s',
    });

    expect(reasonOf(result)).toBe('pattern');
  }, 15_000);

  test('waits for the file it is given', async () => {
    const env = await setup();
    const name = await liveWorker(env, 'waitfile', ['bash']);
    const tools = await mcpTools(makeToolOpts(env, tmpDir));
    const file = join(tmpDir, 'done-98');
    setTimeout(() => void Bun.write(file, 'x'), 300);

    const result = await tools.umbel_wait({ name, until: 'file', file, timeout: '10s' });

    expect(reasonOf(result)).toBe('file');
  }, 15_000);

  test('refuses until=pattern without a pattern', async () => {
    const env = await setup();
    const tools = await mcpTools(makeToolOpts(env, tmpDir));
    await expect(
      tools.umbel_wait({ name: sessionName('nopat'), until: 'pattern' }),
    ).rejects.toThrow('pattern');
  });
});

// ---------------------------------------------------------------------------
// A call is refused rather than read without the part it misspelt
// ---------------------------------------------------------------------------

describe('unknown arguments', () => {
  // `kill` with `name` for `names` dropped the name and took every session its
  // repo selected (umbel#181).
  test('umbel_kill refuses `name`, and nothing is killed', async () => {
    const env = await setup();
    const name = sessionName('strict');
    await bareSession(name, env);
    CREATED.push(name);
    const tools = await mcpTools(makeToolOpts(env, tmpDir));
    await expect(tools.umbel_kill({ name, repo: '/tmp' })).rejects.toThrow('name');
    expect(await hasSession(name)).toBe(true);
  });

  test('a dry run says would-kill, and kills nothing (umbel#182)', async () => {
    const env = await setup();
    const name = sessionName('dry');
    await bareSession(name, env);
    CREATED.push(name);
    const tools = await mcpTools(makeToolOpts(env, tmpDir));
    const { content } = await tools.umbel_kill({ names: [name], dryRun: true });
    expect(JSON.parse(content[0]?.text ?? '')).toEqual([{ name, outcome: 'would-kill' }]);
    expect(await hasSession(name)).toBe(true);
  });
});
