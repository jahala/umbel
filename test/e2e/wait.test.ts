import { describe, expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readEvent } from '../../src/adapters/state/index.ts';
import { bench } from '../support/bench.ts';
import { type Run, sendFrom, turn, umbel } from '../support/cli.ts';
import { type FakeWorker, FIXTURES, fakeEnv, spawnWorker } from '../support/fakes.ts';
import { bareSession } from '../support/session.ts';
import { until } from '../support/until.ts';

// A turn claude's provider refused ends with no stop. Its StopFailure hook says so
// at once, and what it says decides the reason: a person has to act, or trying
// again may work (umbel#75, umbel#129, umbel#204, umbel#207). Each payload is one
// that 2.1.358 sent.

const at = bench();
const recorded = (name: string): string => join(FIXTURES, 'refused', `claude-2.1.358-${name}.json`);

async function started(fake: Record<string, string>): Promise<FakeWorker> {
  const w = await spawnWorker(at, { fake });
  await sendFrom(w.name, 'go', w.env);
  return w;
}

async function waited(w: FakeWorker) {
  const { stdout, code } = await umbel(['wait', w.name, '--json', '--timeout', '30s'], w.env);
  const { reason, inputReason, message } = JSON.parse(stdout);
  return { code, reason, inputReason, message };
}

describe('a turn the provider of claude refused', () => {
  test.each([
    [
      'usage-limit',
      { code: 126, reason: 'input', inputReason: 'idle' },
      "You've hit your limit · resets 7:35pm (Europe/Oslo)",
    ],
    [
      '402',
      { code: 126, reason: 'input', inputReason: 'idle' },
      'API Error: 402 Insufficient Balance',
    ],
    [
      'signed-out',
      { code: 126, reason: 'input', inputReason: 'sign-in' },
      'claude is asking a person to sign in: "Not logged in · Please run /login"',
    ],
    ['500', { code: 122, reason: 'provider-error', inputReason: undefined }, 'API Error: 500'],
    [
      'no-model',
      { code: 122, reason: 'provider-error', inputReason: undefined },
      "There's an issue with the selected model",
    ],
  ])('%s ends the wait at once, for the reason a caller can act on', async (name, how, words) => {
    const w = await started({ FAKE_CLAUDE_REFUSED: recorded(name) });
    const { message, ...rest } = await waited(w);
    expect(rest).toEqual(how);
    expect(message).toStartWith(words);
  });

  // claude's idle notification follows a minute later, and says nothing of it.
  test('is still what a later look finds, after the idle notification', async () => {
    const w = await started({ FAKE_CLAUDE_REFUSED: recorded('500') });
    await waited(w);
    await until('claude says it is idle', async () =>
      (await umbel(['capture', w.name], w.env)).stdout.includes('reminded'),
    );
    expect(await waited(w)).toMatchObject({ code: 122, reason: 'provider-error' });
    const [entry] = JSON.parse((await umbel(['status', w.name, '--json'], w.env)).stdout);
    expect(entry).toMatchObject({ state: 'idle', needsInput: false });
  });

  // The Agent tool hands the refusal to the main turn, which goes on.
  test('is not the turn of the worker when a helper of it was refused', async () => {
    const w = await started({
      FAKE_CLAUDE_HELPER_REFUSED: recorded('helper'),
      FAKE_CLAUDE_DELAY: '1500',
    });
    expect(await waited(w)).toMatchObject({ code: 0, reason: 'stop' });
  });
});

// codex fires no hook for a turn its provider refused, so a wait held to its
// deadline and then said nothing of the usage limit it had met. The transcript
// says it, and the CLI must: exit 122 with codex's own line, at once, and
// nothing of it once the next turn has gone well.

const LIMIT = join(FIXTURES, 'error/codex-0.154-limit-rollout.jsonl');

test('a turn codex refused ends the wait with its reason, and the next turn is its own', async () => {
  const { name, env } = await spawnWorker(at, {
    provider: 'codex',
    fake: { FAKE_CODEX_FAILED_TURN: LIMIT },
  });

  const refused = await turn(name, 'one', env);
  expect(refused.code).toBe(122);
  expect(JSON.parse(refused.stdout)).toMatchObject({
    reason: 'provider-error',
    message: expect.stringMatching(
      /You've hit your usage limit\.[\s\S]*try again at Dec 25th, 2026 12:37 AM/,
    ),
  });
  // Its turn is over, so it is not busy.
  const listed = await umbel(['status', '--json', name], env);
  expect(JSON.parse(listed.stdout)).toMatchObject([{ state: 'idle' }]);

  const answered = await turn(name, 'two', env);
  expect(answered.code).toBe(0);
  expect(JSON.parse(answered.stdout)).toMatchObject({ reason: 'stop' });
  expect((await umbel(['read', name], env)).stdout).toContain('Response to: two');
});

// umbel#105 through the CLI a conductor calls: a worker on its CLI's sign-in
// screen ends `wait --json` as input (exit 126), and the JSON says it is a
// sign-in. The MCP face carried inputReason; the CLI's JSON did not.

const SIGN_IN = join(FIXTURES, 'sign-in/gemini-0.46.0-sign-in.txt');

describe('umbel wait --json on a worker at its sign-in screen', () => {
  test('exits 126 with inputReason sign-in and the line', async () => {
    const shows = ['bash', '-c', `cat '${SIGN_IN}'; exec sleep 60`];
    await bareSession('signin', at.env, shows, { provider: 'gemini' });

    const waited = await umbel(['wait', '--json', '--timeout', '30s', 'signin'], at.env);

    expect(waited.code).toBe(126);
    expect(JSON.parse(waited.stdout)).toMatchObject({
      reason: 'input',
      inputReason: 'sign-in',
      message: expect.stringContaining('How would you like to authenticate for this project?'),
    });
  });
});

/**
 * jahala/umbel#118 end to end: a CLI a worker starts inherits UMBEL_STATE and
 * UMBEL_SESSION_ID, so its hook fires the worker's own stop. A real claude
 * worker running `opencode` by hand settled `wait` mid-turn this way.
 *
 * The fake worker fires a stop hook under another session's id in the middle of
 * its turn, then keeps working. Only the worker's own stop may settle `wait`,
 * and the nested one must leave events/stop, events/transcript-path and
 * events/log untouched. Identity is bound by the provider's start event; with
 * nothing bound, the old behaviour stands.
 */
const OUTER_PROMPT = 'outer turn';

// One turn of a worker that starts another CLI, whose hook fires in the middle.
async function nestedTurn(
  fake: Record<string, string> = {},
): Promise<FakeWorker & { waited: Run }> {
  const nested = join(at.root, 'nested.jsonl');
  await writeFile(
    nested,
    '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"nested reply"}]}}',
  );
  const w = await spawnWorker(at, {
    fake: {
      FAKE_CLAUDE_NESTED_HOOK: join(at.state, 'hooks', 'stop.sh'),
      FAKE_CLAUDE_NESTED_TRANSCRIPT: nested,
      // Longer than read-at-stop's settle window: a stop taken mid-turn finds the
      // fake's partial entry and waits out the window before reading it, while the
      // outer turn is still running.
      FAKE_CLAUDE_POST_NESTED_MS: '6500',
      ...fake,
    },
  });
  return { ...w, waited: await turn(w.name, OUTER_PROMPT, w.env) };
}

describe('a CLI a worker starts must not fire the worker stop', () => {
  test('the nested stop is ignored; wait settles on the worker own stop', async () => {
    const { name, env, waited } = await nestedTurn();
    expect(waited.code).toBe(0);
    const payload = JSON.parse(waited.stdout) as { reason?: string; message?: string };
    expect(payload).toMatchObject({ reason: 'stop' });
    // The stop wait settled on carried the turn's final message.
    expect(payload.message).toBeUndefined();

    // The start event bound the worker's own id.
    expect(await readEvent(name, 'worker-session', at.env)).toBe(name);
    // The turn that settled wait is the outer one: its final message is on disk.
    const read = await umbel(['read', name], env);
    expect(read.code).toBe(0);
    expect(read.stdout).toContain(`Response to: ${OUTER_PROMPT}`);
    // The nested payload carried its own transcript path; it never replaced ours.
    const transcriptPath = await readEvent(name, 'transcript-path', at.env);
    const own = fakeEnv('claude', at).FAKE_CLAUDE_JSONL_DIR ?? '';
    expect(transcriptPath.trim()).toBe(join(own, `${name}.jsonl`));
  });

  test('with nothing bound yet, the nested stop still counts (today behaviour)', async () => {
    const { waited } = await nestedTurn({ FAKE_CLAUDE_NO_START_EVENT: '1' });
    expect(waited.code).toBe(0);
    // The nested stop was counted: wait reports that the handback it saw was
    // not the worker's own final message.
    const payload = JSON.parse(waited.stdout) as { reason?: string; message?: string };
    expect(payload).toMatchObject({ reason: 'stop' });
    expect(payload.message).toContain('not in the transcript');
  });
});

/**
 * jahala/umbel#167 end to end: opencode's plugin fires its stop on
 * session.status idle, and idle can land before the turn's final message is on
 * disk. A conductor that trusted that stop sent a follow-up and interrupted a
 * worker that was still finishing, so wait must hold the stop until the export
 * shows a completed reply.
 *
 * The fake fires the stop immediately, keeps `export` on a mid-turn shape, and
 * replaces it with a completed message only after a delay. A wait that trusts
 * the stop alone returns within milliseconds; one that reads the export waits
 * for the handback.
 */
// Longer than the time a stop alone would take to settle, and longer than the
// read-at-stop poll, so a wait that reads the export cannot return before it.
const FINAL_AFTER_MS = 1500;

const spawnOpencode = (fake: Record<string, string>): Promise<FakeWorker> =>
  spawnWorker(at, { provider: 'opencode', fake });
interface WaitPayload {
  reason?: string;
  message?: string;
}

async function waitForTurn(w: FakeWorker) {
  const since = await sendFrom(w.name, 'do the work', w.env);
  const started = Date.now();
  const waited = await umbel(['wait', '--json', w.name, '--since', String(since)], w.env);
  const payload = JSON.parse(waited.stdout) as WaitPayload;
  return { code: waited.code, payload, elapsedMs: Date.now() - started };
}

describe('umbel wait on an opencode stop that precedes the handback', () => {
  test('the stop is held until the export holds the final message', async () => {
    const w = await spawnOpencode({ FAKE_OPENCODE_FINAL_AFTER_MS: String(FINAL_AFTER_MS) });

    const { code, payload, elapsedMs } = await waitForTurn(w);

    expect(code).toBe(0);
    expect(payload.reason).toBe('stop');
    // The handback arrived, so no lag is reported.
    expect(payload.message).toBeUndefined();
    // The stop alone would have settled this in milliseconds; the final export
    // appears only after the delay, so the wait cannot have returned before it.
    expect(elapsedMs).toBeGreaterThanOrEqual(FINAL_AFTER_MS - 500);

    const read = await umbel(['read', w.name], w.env);
    expect(read.code).toBe(0);
    expect(read.stdout).toContain('the final report');
  });

  test('a turn that ends with no final message is reported, not handed back as done', async () => {
    const w = await spawnOpencode({ FAKE_OPENCODE_FINAL_AFTER_MS: '0' });

    const { code, payload, elapsedMs } = await waitForTurn(w);

    expect(code).toBe(0);
    expect(payload.reason).toBe('stop');
    expect(payload.message).toContain('not in the transcript');
    // It held for the whole settle window rather than trusting the stop.
    expect(elapsedMs).toBeGreaterThanOrEqual(4000);
  });

  // A provider that answers 402 ends the turn, and opencode goes idle as it does
  // after a good one. Trusting that stop told the caller the work was done.
  test('a turn the provider refused is a failure, with the reason it gave', async () => {
    const recorded = join(FIXTURES, 'opencode', '1.18.18-refused-export.json');
    const w = await spawnOpencode({ FAKE_OPENCODE_FAILED_TURN: recorded });

    const { code, payload } = await waitForTurn(w);

    expect(payload).toMatchObject({ reason: 'provider-error', message: 'Insufficient balance' });
    expect(code).toBe(122);
  });
});

// umbel#106: a worker can end its turn with a command it started still running.
// `wait` at stop and `status --json` both report it, so a caller does not take a
// stop for a quiet worktree. The fake starts the command through `<shell> -c`,
// as Claude Code's Bash tool does, and leaves it running past the stop hook.

interface RunningCommand {
  pid: number;
  command: string;
}

async function listedCommands(w: FakeWorker): Promise<RunningCommand[]> {
  const result = await umbel(['status', w.name, '--json'], w.env);
  expect(result.code).toBe(0);
  const parsed = JSON.parse(result.stdout) as Array<{ runningCommands: RunningCommand[] }>;
  return parsed[0]?.runningCommands ?? [];
}

describe('a stopped worker that left a command running', () => {
  test('wait at stop and status report it; both report none after it ends', async () => {
    const w = await spawnWorker(at, { fake: { FAKE_CLAUDE_BACKGROUND_CMD: 'sleep 30' } });
    const stopped = await turn(w.name, 'start it', w.env);
    expect(stopped.code).toBe(0);
    const payload = JSON.parse(stopped.stdout) as {
      reason: string;
      runningCommands?: RunningCommand[];
    };
    expect(payload.reason).toBe('stop');
    expect(payload.runningCommands).toHaveLength(1);
    expect(payload.runningCommands?.[0]?.command).toBe('sleep');

    // The same answer from a separate `status` process, which reads the pane's
    // live process tree rather than anything the wait kept.
    const listed = await listedCommands(w);
    expect(listed).toHaveLength(1);
    const pid = listed[0]?.pid;
    expect(pid).toBeNumber();

    // End the command rather than waiting out its sleep, then poll the status
    // until the pane is quiet. The event is the command's exit, not a delay.
    process.kill(pid as number, 'SIGTERM');
    await until('the pane is quiet', async () => (await listedCommands(w)).length === 0);
    expect(await listedCommands(w)).toEqual([]);
  });

  test('a worker that left nothing running reports an empty list', async () => {
    const w = await spawnWorker(at);
    const stopped = await turn(w.name, 'hello', w.env);
    expect(stopped.code).toBe(0);
    const payload = JSON.parse(stopped.stdout) as { runningCommands?: RunningCommand[] };
    expect(payload.runningCommands).toEqual([]);
    expect(await listedCommands(w)).toEqual([]);
  });
});
