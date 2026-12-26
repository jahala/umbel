import { afterAll, describe, expect, test } from 'bun:test';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { execute } from '../../src/adapters/exec.ts';
import {
  capturePane,
  killSession,
  newSession,
  paneState,
  sendText,
  socketFor,
} from '../../src/adapters/tmux.ts';
import type { Env } from '../../src/core/env.ts';
import { TmuxError } from '../../src/core/errors.ts';
import { bench } from '../support/bench.ts';
import { withEnv } from '../support/cli.ts';
import { linesOf } from '../support/fakes.ts';
import { socketOf } from '../support/test-run.ts';
import { hasSession, listSessions, pathWithTmux } from '../support/tmux.ts';
import { until } from '../support/until.ts';

const at = bench();
const name = 'worker';
const start = (session = name, cmd = ['bash']): Promise<void> =>
  newSession({ name: session, cwd: at.cwd, cmd });

const paneShowing = (session: string, ...texts: string[]): Promise<string> =>
  until(`${session} shows ${texts.join(' and ')}`, async () => {
    const pane = await capturePane(session);
    return texts.every((text) => pane.includes(text)) ? pane : undefined;
  });

describe('newSession, hasSession and listSessions', () => {
  test('a session that was made is found, under its bare name, and no other', async () => {
    for (const each of ['one', 'two']) await start(each);
    expect((await listSessions()).sort()).toEqual(['one', 'two']);
    expect(await hasSession('one')).toBe(true);
    expect(await hasSession('three')).toBe(false);
  });

  test('a worker argument ending in ; stays one argument', async () => {
    await start(name, ['printf', '<%s>', 'one;', ';', 'two']);
    expect((await paneShowing(name, 'two')).trim()).toStartWith('<one;><;><two>');
  });
});

describe('sendText + capturePane', () => {
  test('single-line send appears in capturePane', async () => {
    await start();
    await sendText(name, 'echo ONE-LINE');
    await paneShowing(name, 'ONE-LINE');
  });

  // tmux reads a leading dash as its own option and a closing `;` as the end of
  // its command.
  test('text that looks like tmux syntax arrives as typed', async () => {
    await start(name, ['cat']);
    for (const text of ['-l is a flag', 'rm the file;', 'a \\; b;;', '--']) {
      await sendText(name, text);
      // The terminal shows what is typed, and cat says it again.
      await until(`${text} twice on the pane`, async () => {
        const lines = (await capturePane(name)).split('\n');
        return lines.filter((line) => line === text).length === 2;
      });
    }
  });

  // Every process on the machine can read another's command line.
  test('no text is on a command line, however short', async () => {
    await start();
    const log = join(at.root, 'argv');
    const PATH = await pathWithTmux(at, `printf '%s\\n' "$*" >> '${log}'\nreal "$@"`);
    await withEnv({ PATH }, () => sendText(name, ': my-secret'));
    const argv = (await linesOf(log)).join('\n');
    expect(argv).toContain('Enter');
    expect(argv).not.toContain('my-secret');
    await paneShowing(name, 'my-secret');
  });

  test('multi-line send all lines appear in capturePane', async () => {
    await start();
    await sendText(name, 'echo FIRST-LINE\necho SECOND-LINE');
    await paneShowing(name, 'FIRST-LINE', 'SECOND-LINE');
  });

  test('long text (>1000 chars) uses load-buffer path', async () => {
    await start();
    await sendText(name, `echo LONG-LINE-${'x'.repeat(1010)}`);
    await paneShowing(name, 'LONG-LINE-');
  });

  test('sends to two sessions at once do not collide', async () => {
    for (const each of ['one', 'two']) await start(each);
    await Promise.all([sendText('one', 'echo FOR-ONE'), sendText('two', 'echo FOR-TWO')]);
    expect(await paneShowing('one', 'FOR-ONE')).not.toContain('FOR-TWO');
    expect(await paneShowing('two', 'FOR-TWO')).not.toContain('FOR-ONE');
  });

  test('capturePane on non-existent session throws TmuxError', async () => {
    await expect(capturePane(name, 10)).rejects.toBeInstanceOf(TmuxError);
  });
});

describe('killSession', () => {
  test('kill is idempotent — no error if session already gone', async () => {
    await start();
    await killSession(name);
    expect(await hasSession(name)).toBe(false);
    await killSession(name);
  });
});

// `tmux kill-server` is not scoped to anything: a test run that used it reaped live
// workers of other agents on the same machine. TMUX_TMPDIR points tmux at an empty
// socket dir where no server has ever run, which reaches the identical catch path
// with no blast radius.
describe('paneStates with no server', () => {
  test('returns [] when tmux server is not running', async () => {
    // Run the real adapter in a child, because Bun.spawn snapshots the
    // environment at startup: mutating process.env.TMUX_TMPDIR here would not
    // reach the tmux it shells out to, and the assertion would silently read
    // the machine's actual sessions instead of an empty socket.
    const nowhere = join(at.root, 'sockets');
    await mkdir(nowhere);
    const adapter = JSON.stringify(join(import.meta.dir, '../../src/adapters/tmux.ts'));
    const script = `console.log(JSON.stringify([...await (await import(${adapter})).paneStates()]))`;
    const { stdout } = await execute(['bun', '-e', script], {
      env: { ...(process.env as Record<string, string>), TMUX_TMPDIR: nowhere },
    });
    expect(JSON.parse(stdout)).toEqual([]);
  });
});

// tmux resolves `-t name` by prefix when no session has exactly that name, so
// a lookup of a dead worker found a live one whose name it starts (umbel#154).
describe('a session target names exactly one session', () => {
  test('with only <name>b alive, <name> is found by nothing and killing it spares <name>b', async () => {
    const longer = `${name}b`;
    await start(longer);

    expect(await hasSession(name)).toBe(false);
    expect((await paneState(name)).exists).toBe(false);
    await expect(capturePane(name)).rejects.toThrow();
    await killSession(name);

    expect(await hasSession(longer)).toBe(true);
  });
});

/**
 * Socket isolation.
 *
 * umbel used to put every worker on the default tmux socket, alongside the
 * user's own sessions and every other agent's. Anything that reaps that server
 * — a stray `tmux kill-server`, a user tidying up, another agent's cleanup —
 * takes the whole fleet with it, silently: a vanished session leaves no pane
 * and no log, and is indistinguishable from a worker that died on its own.
 *
 * The socket is derived from the state root, so a worker set is only visible to
 * umbel invocations sharing that root. Tests, which use a temp UMBEL_STATE, are
 * therefore isolated from real workers by construction rather than by care.
 */
describe('one socket for each state root', () => {
  const name = 'isolated';
  const live = (env: Env): Promise<void> =>
    newSession({ name, cwd: at.cwd, cmd: ['sleep', '600'] }, env);
  // A server of this run, which the run ends with the rest of its own.
  const socket = (suffix: string): Env => ({
    UMBEL_TMUX_SOCKET: `${socketOf(process.pid)}-${suffix}`,
  });

  // Socket NAMING is a pure function and is unit-tested below. These exercise the
  // runtime consequence — that a session on one socket genuinely cannot be seen
  // from another — with explicit socket names, because the whole test run is
  // pinned to a single socket by test/setup.ts and would otherwise agree with
  // itself no matter what the derivation did.
  describe('tmux socket isolation', () => {
    test('a session on one socket is invisible from another', async () => {
      const [a, b] = [socket('iso-a'), socket('iso-b')];
      await live(a);
      expect(await hasSession(name, a)).toBe(true);
      expect(await hasSession(name, b)).toBe(false);
      expect(await listSessions(b)).not.toContain(name);
    });

    describe('socketFor — derivation', () => {
      // An empty name is no override. The pinned one would short-circuit derivation by
      // design, and make every assertion below vacuously true.
      const socketOn = (UMBEL_STATE?: string): string =>
        socketFor({ UMBEL_STATE, UMBEL_TMUX_SOCKET: '' });
      test('different state roots derive different sockets, and one root the same', () => {
        expect(socketOn('/tmp/root-a')).toBe(socketOn('/tmp/root-a'));
        expect(socketOn('/tmp/root-a')).not.toBe(socketOn('/tmp/root-b'));
      });

      test('never the default socket, whatever the root', () => {
        for (const root of ['/tmp/a', undefined]) expect(socketOn(root)).toMatch(/^umbel-/);
      });

      test('an explicit socket overrides derivation', () => {
        const env = { UMBEL_STATE: '/tmp/root-a', UMBEL_TMUX_SOCKET: 'chosen' };
        expect(socketFor(env)).toBe('chosen');
      });
    });

    // The guarantee that actually matters: a `tmux kill-server` by the user, or
    // by anything else on the default socket, cannot reach an umbel worker.
    test('umbel workers do not appear on the default tmux socket', async () => {
      await live(at.env);
      expect(await hasSession(name)).toBe(true);
      // Read the default socket directly, not through the adapter.
      const { stdout } = await execute(['tmux', 'list-sessions', '-F', '#{session_name}']);
      expect(stdout).not.toContain(name);
    });

    test('two roots sharing an explicit socket can see each other', async () => {
      await live({ UMBEL_STATE: '/tmp/root-a', ...socket('shared') });
      expect(await hasSession(name, { UMBEL_STATE: '/tmp/root-b', ...socket('shared') })).toBe(
        true,
      );
    });
  });
});

describe('the end of a server', () => {
  // A tmux server ends with its last session, and answers a client that reaches
  // it on its way out with an error. Killing the only worker and starting the
  // next one is ordinary use, so none of those answers may reach a caller.

  const ENV = { UMBEL_TMUX_SOCKET: `${socketOf(process.pid)}-exit` };
  const cmd = ['sleep', '60'];
  const cwd = process.cwd();

  afterAll(async () => {
    await killSession('last', ENV);
    await killSession('next', ENV);
  });

  describe('a server whose last session is ending', () => {
    test('takes the next worker, every time', async () => {
      for (let i = 0; i < 40; i++) {
        await newSession({ name: 'last', cwd, cmd }, ENV);
        await Promise.all([
          killSession('last', ENV),
          Bun.sleep(i % 8).then(() => newSession({ name: 'next', cwd, cmd }, ENV)),
        ]);
        expect((await paneState('next', ENV)).exists).toBe(true);
        await killSession('next', ENV);
      }
    });

    test('says the worker is gone, every time', async () => {
      for (let i = 0; i < 40; i++) {
        await newSession({ name: 'last', cwd, cmd }, ENV);
        const looks = [0, 1, 2, 3, 4, 5].map(async (ms) => {
          await Bun.sleep(ms);
          return await paneState('last', ENV);
        });
        await killSession('last', ENV);
        await Promise.all(looks);
        expect((await paneState('last', ENV)).exists).toBe(false);
      }
    });
  });
});

// umbel#98: every deadline umbel keeps is evaluated between tmux calls, and a
// tmux call had no bound of its own. A client that never answers held a wait
// past its timeout, and the poll behind it kept starting more. A call that goes
// unanswered is ended and reported.
describe('a tmux call that goes unanswered', () => {
  const unanswered = async (call: () => Promise<unknown>): Promise<unknown> =>
    await withEnv({ PATH: await pathWithTmux(at, 'exec sleep 600') }, () =>
      call().catch((err: unknown) => err),
    );

  test('ends at its bound and says so', async () => {
    const err = await unanswered(() => capturePane('nobody', 5));
    expect(err).toBeInstanceOf(TmuxError);
    expect((err as TmuxError).message).toContain('did not answer');
  });

  // A silent tmux says nothing about the session. Reporting "no such session"
  // here would turn an unresponsive server into a worker declared gone.
  test('is not read as a session that does not exist', async () => {
    expect(await unanswered(() => hasSession('nobody'))).toBeInstanceOf(TmuxError);
  });
});
