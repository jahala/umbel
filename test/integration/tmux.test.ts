import { describe, expect, test } from 'bun:test';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { execute } from '../../src/adapters/exec.ts';
import {
  capturePane,
  killSession,
  newSession,
  paneState,
  sendText,
} from '../../src/adapters/tmux.ts';
import { TmuxError } from '../../src/core/errors.ts';
import { bench } from '../support/bench.ts';
import { withEnv } from '../support/cli.ts';
import { linesOf } from '../support/fakes.ts';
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
