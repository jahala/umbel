import { describe, expect, test } from 'bun:test';
import { appendFile, readFile, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { execute } from '../../src/adapters/exec.ts';
import { ensureGlobalHooks } from '../../src/adapters/hooks/install.ts';
import * as procs from '../../src/adapters/procs.ts';
import { eventMtime, eventPath, sessionDir } from '../../src/adapters/state/index.ts';
import { SessionNotFoundError } from '../../src/core/errors.ts';
import { kill } from '../../src/operations/cleanup/kill.ts';
import { send } from '../../src/operations/send/send.ts';
import { type StatusEntry, status } from '../../src/operations/views/status.ts';
import { bench } from '../support/bench.ts';
import { withEnv } from '../support/cli.ts';
import { spawnFake } from '../support/fakes.ts';
import {
  bareSession,
  forgetField,
  hookedTranscript,
  notified,
  recordedSession,
} from '../support/session.ts';
import { until } from '../support/until.ts';

const at = bench();
const name = 'worker';

const entryOf = async (of = name): Promise<StatusEntry> => {
  const [entry] = await status({ name: of, env: at.env });
  if (entry === undefined) throw new Error(`status said nothing of ${of}`);
  return entry;
};
const listed = async (opts: Partial<Parameters<typeof status>[0]> = {}): Promise<string[]> =>
  (await status({ env: at.env, ...opts })).map((entry) => String(entry.name));

describe('status — listing', () => {
  test('returns the live sessions, the oldest first', async () => {
    await bareSession('younger', at.env, ['bash'], { createdAt: 2 });
    await bareSession('older', at.env, ['bash'], { createdAt: 1 });
    expect(await status({ env: at.env })).toMatchObject([
      { name: 'older', alive: true },
      { name: 'younger', alive: true },
    ]);
  });

  test('returns empty array when no sessions exist', async () => {
    expect(await status({ env: at.env })).toEqual([]);
  });

  // A machine that has spawned workers all day holds hundreds of tombstones,
  // and a caller asking "what is running" wants the live ones (umbel#70).
  test('leaves a dead session out unless all is set', async () => {
    await bareSession('live', at.env);
    await recordedSession('gone', at.env);
    expect(await listed()).toEqual(['live']);
    expect((await listed({ all: true })).sort()).toEqual(['gone', 'live']);
  });
});

describe('status — single session', () => {
  test('returns entry for named session', async () => {
    for (const each of [name, 'other']) await bareSession(each, at.env);
    expect(await status({ name, env: at.env })).toMatchObject([{ name, alive: true }]);
  });

  // The single-session read is how a caller asks about a worker it killed: the
  // tombstone still answers (umbel#65).
  test('answers for a killed worker, and says dead', async () => {
    await bareSession(name, at.env);
    await kill({ name, env: at.env });
    expect(await entryOf()).toMatchObject({ alive: false, state: 'dead' });
  });

  test('throws SessionNotFoundError for missing session', async () => {
    await expect(entryOf()).rejects.toBeInstanceOf(SessionNotFoundError);
  });
});

describe('status — lastActivityAt', () => {
  test('is the time of the last hook', async () => {
    await bareSession(name, at.env);
    await writeFile(eventPath(name, 'log', at.env), '1 stop\n');
    expect((await entryOf()).lastActivityAt).toBe(await eventMtime(name, 'log', at.env));
  });

  // The events log advances only when a hook fires. A worker eleven minutes
  // into its first turn has no hook yet, so LAST read as `—` and nothing in the
  // listing told a working worker from a wedged one (umbel#71).
  test('a turn in progress reaches LAST through the transcript mtime', async () => {
    await bareSession(name, at.env);
    const transcript = await hookedTranscript(name, at.env, '');
    // Later than any hook, as a transcript mid-turn is.
    const written = Date.now() + 60_000;
    await utimes(transcript, written / 1000, written / 1000);
    expect((await entryOf()).lastActivityAt).toBeCloseTo(written, -1);
  });
});

// What the worker is doing, in one word (umbel#71).
describe('status — state', () => {
  const reaches = (state: StatusEntry['state']): Promise<unknown> =>
    until(`the worker is ${state}`, async () => (await entryOf()).state === state);

  // codex and agy report no turn start, so umbel's own send is the signal there: a
  // turn is open from the prompt umbel typed until the next stop. A cloud box stays
  // awake only while a worker is busy, so without this a codex box would sleep in the
  // middle of a turn.
  test.each([
    ['', false],
    [' for a provider with no turn-start signal', true],
  ])('busy while a turn is open, idle once its stop lands%s', async (_, silent) => {
    const release = join(at.root, 'release');
    await spawnFake(at, { name, env: { FAKE_CLAUDE_HOLD: release } });
    if (silent) await forgetField(name, at.env, 'turnStartEvent');

    await send({ name, prompt: 'work', env: at.env });
    expect((await entryOf()).state).toBe('busy');

    await writeFile(release, '');
    await reaches('idle');
  });

  // A worker spawned by an older umbel carries no turn-start hook. Without the
  // signal there is no way to tell a turn in progress from an idle worker, so
  // the word stays the one that is certainly true.
  test('alive when the session records no turn-start signal', async () => {
    await bareSession(name, at.env);
    await writeFile(eventPath(name, 'stop', at.env), '');
    expect((await entryOf()).state).toBe('alive');
  });

  test('a slash command opens no turn', async () => {
    await spawnFake(at, { name });
    await forgetField(name, at.env, 'turnStartEvent');
    await send({ name, prompt: '/clear', env: at.env });
    expect((await entryOf()).state).toBe('alive');
  });
});

describe('status — needsInput', () => {
  // claude fires idle_prompt about a minute after it finishes a turn: it is done
  // and waiting for its next prompt, not asking a person anything. Seen on
  // 2026-10-26: three finished workers all read `input` in ls.
  test.each([
    [
      'a pending permission prompt',
      { notification_type: 'permission_prompt', message: 'Claude needs your permission' },
      { state: 'input', needsInput: true, needsInputReason: 'permission' },
    ],
    [
      'the done-and-idle prompt',
      { notification_type: 'idle_prompt', message: 'Claude is waiting for your input' },
      { state: 'idle', needsInput: true, needsInputReason: 'idle' },
    ],
    [
      'a request that names its tool',
      { hook_event_name: 'PermissionRequest', tool_name: 'shell' },
      { needsInput: true, needsInputReason: 'permission', pendingTool: 'shell' },
    ],
    [
      'news that asks for nothing',
      { notification_type: 'auth_success', message: 'login ok' },
      { needsInput: false },
    ],
  ])('says what %s means', async (_, payload, answer) => {
    await bareSession(name, at.env, ['bash'], { turnStartEvent: 'turn-start' });
    await notified(name, at.env, payload);
    expect(await entryOf()).toMatchObject(answer);
  });

  test('is false for a session with no pending notification', async () => {
    await bareSession(name, at.env);
    expect((await entryOf()).needsInput).toBe(false);
  });
});

// The real installed script, driven as claude drives it: payload on stdin, the
// session in the environment.
async function statusLine(payload: object): Promise<void> {
  const { statusLineScriptPath } = await ensureGlobalHooks(at.env);
  const { code } = await execute([statusLineScriptPath], {
    input: JSON.stringify(payload),
    env: { PATH: process.env.PATH ?? '', ...at.env, UMBEL_SESSION_ID: name },
  });
  expect(code).toBe(0);
}

// umbel#69
describe('status — reportedModel', () => {
  test("claude's statusline names the model from launch, before any turn", async () => {
    await bareSession(name, at.env);
    await statusLine({ model: { id: 'claude-opus-5-5', display_name: 'Opus' } });
    const entry = await entryOf();
    expect(entry.model).toBeUndefined();
    expect(entry.reportedModel).toBe('claude-opus-5-5');
  });

  test("the spawn's --model is the answer when one was given", async () => {
    await spawnFake(at, { name, model: 'sonnet' });
    const entry = await entryOf();
    expect(entry.model).toBe('sonnet');
    expect(entry.reportedModel).toBeUndefined();
  });
});

describe('status — subscription quota', () => {
  // The payload claude writes carries epoch seconds, so status must convert it
  // rather than dropping the reset time (umbel#165).
  test.each([
    [
      'a reset time in words',
      { five_hour: { used_percentage: 94, resets_at: '2026-09-05T21:20:00Z' } },
      { fiveHourPct: 94, resetsAt: '2026-09-05T21:20:00Z' },
    ],
    [
      'a numeric resets_at',
      { seven_day: { used_percentage: 40, resets_at: 1794362400 } },
      { sevenDayPct: 40, resetsAt: '2026-11-11T02:00:00.000Z' },
    ],
  ])('the installed statusline script turns %s into a quota field', async (_, limits, quota) => {
    await bareSession(name, at.env);
    await statusLine({ model: { display_name: 'Opus' }, rate_limits: limits });
    expect((await entryOf()).quota).toEqual(quota);
  });

  test('a worker with no reported limits carries no quota field', async () => {
    await bareSession(name, at.env);
    expect((await entryOf()).quota).toBeUndefined();
  });
});

describe('status — effective routing (baseUrl)', () => {
  const url = 'https://api.deepseek.com/anthropic';

  test('is the endpoint the worker was given, without its auth token', async () => {
    const secret = 'sk-must-not-appear-in-status';
    const workerEnv = { ANTHROPIC_BASE_URL: url, ANTHROPIC_AUTH_TOKEN: secret };
    await spawnFake(at, { name, workerEnv });
    const entry = await entryOf();
    expect(entry.baseUrl).toBe(url);
    expect(JSON.stringify(entry)).not.toContain(secret);
  });

  test('is null for a worker with no custom endpoint', async () => {
    await withEnv({ ANTHROPIC_BASE_URL: undefined }, () => spawnFake(at, { name }));
    expect((await entryOf()).baseUrl).toBeNull();
  });

  test('a password in the endpoint reaches neither the record nor the answer', async () => {
    const ANTHROPIC_BASE_URL = 'https://me:hunter2secret@proxy.example/v1';
    await spawnFake(at, { name, workerEnv: { ANTHROPIC_BASE_URL } });
    const record = await readFile(join(sessionDir(name, at.env), 'meta.json'), 'utf8');
    expect(record).toContain('proxy.example');
    expect(record + JSON.stringify(await entryOf())).not.toContain('hunter2secret');
  });
});

// A model request that is out and unanswered.
describe('status — awaitingProviderSince', () => {
  const REQUEST_AT = '2026-10-21T19:27:24.799Z';
  const lines = (...entries: object[]): string =>
    entries.map((entry) => `${JSON.stringify(entry)}\n`).join('');

  test('is the unanswered request time, and gone once the answer lands', async () => {
    await bareSession(name, at.env);
    const transcript = await hookedTranscript(
      name,
      at.env,
      lines(
        { type: 'user', message: { role: 'user', content: 'go' } },
        { type: 'api-request', timestamp: REQUEST_AT, querySource: 'repl_main_thread' },
        { type: 'last-prompt', lastPrompt: 'go' },
      ),
    );
    expect((await entryOf()).awaitingProviderSince).toBe(REQUEST_AT);

    const content = [{ type: 'text', text: 'done' }];
    const message = { role: 'assistant', content, stop_reason: 'end_turn' };
    await appendFile(transcript, lines({ type: 'assistant', message }));
    expect((await entryOf()).awaitingProviderSince).toBeUndefined();
  });

  test('is absent for a worker with no transcript yet', async () => {
    await bareSession(name, at.env);
    expect((await entryOf()).awaitingProviderSince).toBeUndefined();
  });
});

describe('status: one part that cannot be read', () => {
  test('a process list that does not come leaves the rest of the answer standing', async () => {
    await bareSession(name, at.env);
    const [entry] = await status({
      env: at.env,
      deps: { procs: { ...procs, list: () => Promise.reject(new Error('ps did not answer')) } },
    });
    expect(entry).toMatchObject({ name, alive: true });
    expect(entry?.runningCommands).toBeUndefined();
  });
});
