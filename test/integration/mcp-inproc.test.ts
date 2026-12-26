// umbel's tools as an MCP client calls them, in this process: the real server,
// real tmux, a fake claude and a temporary state root.

import { describe, expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as state from '../../src/adapters/state/index.ts';
import { eventPath } from '../../src/adapters/state/index.ts';
import type { McpServerOpts } from '../../src/faces/mcp.ts';
import { kill } from '../../src/operations/cleanup/kill.ts';
import type { StatusEntry } from '../../src/operations/views/status.ts';
import { bench } from '../support/bench.ts';
import { fakeProgram, linesOf, pathWith, spawnFake } from '../support/fakes.ts';
import { git, gitRepo } from '../support/git.ts';
import { type McpTools, mcpClient, mcpTools } from '../support/mcp.ts';
import { bareSession, hookedTranscript, notified, recordedSession } from '../support/session.ts';
import { hasSession } from '../support/tmux.ts';
import { until } from '../support/until.ts';

const at = bench();
const name = 'worker';

const tools = (opts: Partial<McpServerOpts> = {}): Promise<McpTools> =>
  mcpTools({ env: at.env, ...opts });

// The text a tool answers with, and the value in it when that is JSON.
async function answerOf(
  tool: keyof McpTools,
  args: Record<string, unknown> = {},
  opts: Partial<McpServerOpts> = {},
): Promise<string> {
  return (await (await tools(opts))[tool](args)).content[0]?.text ?? '';
}
const jsonOf = async (...call: Parameters<typeof answerOf>) => JSON.parse(await answerOf(...call));
const statusOf = async (args: Record<string, unknown> = {}): Promise<StatusEntry[]> =>
  await jsonOf('umbel_status', args);

const user = (text: string): object => ({
  type: 'user',
  message: { role: 'user', content: [{ type: 'text', text }] },
});
const assistant = (id: string, text: string, extra: object = {}): object => ({
  type: 'assistant',
  message: {
    id,
    role: 'assistant',
    content: [{ type: 'text', text }],
    stop_reason: 'end_turn',
    ...extra,
  },
});

// A worker that is gone, and the transcript it left.
async function left(...entries: object[]): Promise<void> {
  await recordedSession(name, at.env);
  const transcript = entries.map((entry) => `${JSON.stringify(entry)}\n`).join('');
  await hookedTranscript(name, at.env, transcript);
}

describe('umbel_spawn', () => {
  test('refuses a name that is not one', async () => {
    const asked = { name: 'INVALID NAME WITH SPACES', cwd: at.cwd };
    await expect(answerOf('umbel_spawn', asked)).rejects.toThrow('at name');
  });
});

describe('umbel_spawn: the worker is the one that was asked for', () => {
  // The tool takes no binary, so the fakes stand on the worker's PATH under the
  // names of the real CLIs. Both, so that no mistake here can start a real one.
  async function spawnTool(asked: Record<string, unknown>) {
    await fakeProgram(at, 'codex');
    const argv = join(at.root, 'argv');
    const env = {
      PATH: await pathWith(at, 'claude'),
      FAKE_CLAUDE_ARGV: argv,
    };
    expect(await jsonOf('umbel_spawn', { name, cwd: at.cwd, env, ...asked })).toEqual({ name });
    const [entry] = await statusOf({ name });
    return { entry, argv: await linesOf(argv) };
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
    expect(entry?.scratch).toBeString();
    expect(argv).toContain('--strict-mcp-config');
    expect(argv.join(' ')).toContain('--model sonnet');
    expect(argv.join(' ')).toContain('"defaultMode":"bypassPermissions"');
  });

  test('by the provider it names', async () => {
    const { entry, argv } = await spawnTool({ provider: 'codex' });
    expect(entry).toMatchObject({ alive: true, provider: 'codex' });
    // The fake claude never ran.
    expect(argv).toEqual([]);
  });
});

describe('umbel_send', () => {
  test('send to non-existent session propagates error', async () => {
    await expect(answerOf('umbel_send', { name, prompt: 'hello' })).rejects.toThrow(
      'Session not found',
    );
  });
});

describe('umbel_status', () => {
  test('status with no name returns array (empty when no sessions)', async () => {
    expect(await statusOf()).toEqual([]);
  });

  // The MCP face is where the fleet listing broke: 278 tombstones in one
  // 130,325-character result, over the client's limit (umbel#70).
  test('live sessions only by default, every session with all', async () => {
    for (const each of ['live', 'gone']) await bareSession(each, at.env);
    await kill({ name: 'gone', env: at.env });
    const listed = async (args: Record<string, unknown> = {}) =>
      (await statusOf(args)).map((entry) => [String(entry.name), entry.alive]).sort();

    expect(await listed()).toEqual([['live', true]]);
    expect(await listed({ all: true })).toEqual([
      ['gone', false],
      ['live', true],
    ]);
    // A named status answers for a dead session too.
    expect(await listed({ name: 'gone' })).toEqual([['gone', false]]);
  });

  test('repo keeps only the sessions of that repository', async () => {
    // A repository with a linked worktree, and a directory outside any.
    const repo = await gitRepo(join(at.root, 'repo'));
    const worktree = join(at.root, 'repo-wt');
    await git(repo, 'worktree', 'add', '-q', '--detach', worktree);
    await spawnFake(at, { name: 'inside', cwd: repo });
    await spawnFake(at, { name: 'outside' });

    // The filter compares the main worktree, not the worktree the worker runs in.
    expect(await statusOf({ repo: worktree })).toEqual([
      expect.objectContaining({ name: 'inside', repo }),
    ]);
  });
});

describe('umbel_read', () => {
  test('a worker that has not answered yet is an error, never an empty answer', async () => {
    await recordedSession(name, at.env);
    await expect(answerOf('umbel_read', { name })).rejects.toThrow('has not answered');
  });

  // A client shown structured content may show that alone, and once it held the
  // usage and no answer (umbel#183).
  test('the answer is in the text and in structuredContent, beside the turn usage', async () => {
    const usage = { input_tokens: 11, output_tokens: 3 };
    await left(
      user('go'),
      assistant('m-usage', 'Token usage answer.', { model: 'fake-model', usage }),
    );
    const result = await (await tools()).umbel_read({ name });
    expect(result.content[0]?.text).toBe('Token usage answer.');
    expect(result.structuredContent).toEqual({
      text: 'Token usage answer.',
      usage: { inputTokens: 11, outputTokens: 3, model: 'fake-model' },
    });
  });
});

describe('umbel_read views', () => {
  const view = (args: Record<string, unknown>): Promise<string> =>
    answerOf('umbel_read', { name, ...args });

  test('screen is the pane', async () => {
    await bareSession(name, at.env, ['sh', '-c', 'echo ON-THE-SCREEN; exec sleep 60']);
    const screen = async () => (await view({ view: 'screen', lines: 10 })).trim();
    expect(await until('text on the screen', screen)).toBe('ON-THE-SCREEN');
  });

  test('actions is the digest, and diff is what changed between two turns', async () => {
    await left(
      user('one'),
      assistant('m1', 'same\nold'),
      user('two'),
      assistant('m2', 'same\nnew'),
    );
    expect(await view({ view: 'actions' })).toContain('Final message');
    const diff = await view({ view: 'diff' });
    expect(diff).toContain('-old');
    expect(diff).toContain('+new');
    expect(await view({ view: 'diff', from: -1, to: -1 })).not.toContain('+new');
  });

  // Ignoring it would answer something other than what was asked.
  test('a field of another view is refused', async () => {
    await recordedSession(name, at.env);
    await expect(view({ lines: 5 })).rejects.toThrow('view=answer');
    await expect(view({ view: 'screen', tail: 5 })).rejects.toThrow(
      'view=screen takes name, lines',
    );
    await expect(view({ view: 'log', full: true })).rejects.toThrow('"full"');
  });

  test('log is empty before a hook fires, and an unknown session is an error', async () => {
    await recordedSession(name, at.env);
    expect(await view({ view: 'log' })).toBe('');
    await expect(view({ name: 'stranger', view: 'log' })).rejects.toThrow('Session not found');
  });
});

describe('umbel_kill', () => {
  test('kill by name reports the session as killed', async () => {
    await bareSession(name, at.env);
    expect(await jsonOf('umbel_kill', { names: [name], dryRun: false, purge: true })).toEqual([
      { name, outcome: 'killed' },
    ]);
    expect(await hasSession(name)).toBe(false);
  });

  test('a dry run says would-kill, and kills nothing (umbel#182)', async () => {
    await bareSession(name, at.env);
    expect(await jsonOf('umbel_kill', { names: [name], dryRun: true })).toEqual([
      { name, outcome: 'would-kill' },
    ]);
    expect(await hasSession(name)).toBe(true);
  });

  // A call is refused rather than read without the part it misspelt: `kill` with
  // `name` for `names` dropped the name and took every session its repo selected
  // (umbel#181).
  test('umbel_kill refuses `name`, and nothing is killed', async () => {
    await bareSession(name, at.env);
    await expect(answerOf('umbel_kill', { name, repo: '/tmp' })).rejects.toThrow('name');
    expect(await hasSession(name)).toBe(true);
  });
});

// umbel#98: umbel_wait took timeout, until, file and pattern in its schema and
// passed none of them on, so a wait asked for 120s ran to the 30-minute default.
// Each is given here to a worker that never stops.
describe('umbel_wait', () => {
  const waitFor = (args: Record<string, unknown>, opts: Partial<McpServerOpts> = {}) =>
    jsonOf('umbel_wait', { name, ...args }, opts);

  test('wait with already-aborted signal returns reason=aborted', async () => {
    await bareSession(name, at.env);
    const { reason } = await waitFor({ until: 'stop' }, { signal: AbortSignal.abort() });
    expect(reason).toBe('aborted');
  });

  // A wait that tells its caller about a question marks it as told, and the next
  // wait passes over it. Nobody hears a cancelled one.
  test('a call the client cancels ends its wait, which reports nothing', async () => {
    await bareSession(name, at.env);
    await writeFile(eventPath(name, 'sent', at.env), '');
    let looks = 0;
    const eventMtime: typeof state.eventMtime = async (...args) => {
      looks += 1;
      return await state.eventMtime(...args);
    };
    const client = await mcpClient({ env: at.env, deps: { fs: { ...state, eventMtime } } });
    const cancel = new AbortController();
    const cancelled = client
      .callTool({ name: 'umbel_wait', arguments: { name } }, undefined, { signal: cancel.signal })
      .then(
        () => 'answered',
        () => 'cancelled',
      );
    await until('the wait looks', () => looks > 0);
    cancel.abort();
    expect(await cancelled).toBe('cancelled');

    const asked = { notification_type: 'permission_prompt', message: 'Allow Bash(ls)?' };
    await notified(name, at.env, asked);
    // Time in which a wait that still ran would take the question.
    await Bun.sleep(1_000);
    expect((await waitFor({ timeout: '30s' })).reason).toBe('input');
  });

  test('ends at the timeout it is given', async () => {
    await bareSession(name, at.env);
    // Without it the wait would run for half an hour.
    expect((await waitFor({ until: 'stop', timeout: '1s' })).reason).toBe('timeout');
  });

  test('waits for the pattern it is given', async () => {
    await bareSession(name, at.env, ['bash', '-c', 'sleep 0.3; echo READY-98; exec sleep 60']);
    const { reason } = await waitFor({ until: 'pattern', pattern: 'READY-98', timeout: '30s' });
    expect(reason).toBe('pattern');
  });

  test('waits for the file it is given', async () => {
    const file = join(at.root, 'done-98');
    await bareSession(name, at.env, ['bash', '-c', `sleep 0.3; touch '${file}'; exec sleep 60`]);
    expect((await waitFor({ until: 'file', file, timeout: '30s' })).reason).toBe('file');
  });

  test('refuses until=pattern without a pattern', async () => {
    await expect(waitFor({ until: 'pattern' })).rejects.toThrow('pattern');
  });
});
