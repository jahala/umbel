import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  capturePane,
  killSession,
  newSession,
  paneState,
  sendText,
} from '../../src/adapters/tmux.ts';
import { TmuxError } from '../../src/core/errors.ts';
import { hasSession, listSessions } from '../support/tmux.ts';

// Each test run uses a unique run-id so parallel runs don't collide.
const RUN_ID = randomBytes(4).toString('hex');
function sessionName(suffix: string): string {
  return `test-${RUN_ID}-${suffix}`;
}

const CREATED: string[] = [];

async function safeKill(name: string): Promise<void> {
  try {
    await killSession(name);
  } catch {
    // ignore — idempotent cleanup
  }
}

afterAll(async () => {
  await Promise.all(CREATED.map(safeKill));
});

describe('newSession + hasSession', () => {
  test('creates a session that hasSession detects', async () => {
    const name = sessionName('create');
    CREATED.push(name);
    await newSession({ name, cwd: '/tmp', cmd: ['bash'] });
    expect(await hasSession(name)).toBe(true);
  });

  test('hasSession returns false for non-existent session', async () => {
    expect(await hasSession(`no-such-session-${RUN_ID}`)).toBe(false);
  });
});

describe('listSessions', () => {
  test('returns only umbel-prefixed sessions we created', async () => {
    const name1 = sessionName('list1');
    const name2 = sessionName('list2');
    CREATED.push(name1, name2);
    await newSession({ name: name1, cwd: '/tmp', cmd: ['bash'] });
    await newSession({ name: name2, cwd: '/tmp', cmd: ['bash'] });

    const sessions = await listSessions();
    // All returned names must be bare (no umbel- prefix)
    for (const s of sessions) {
      expect(s.startsWith('umbel-')).toBe(false);
    }
    expect(sessions).toContain(name1);
    expect(sessions).toContain(name2);
  });
});

describe('sendText + capturePane', () => {
  let sessionForSend: string;

  beforeAll(async () => {
    sessionForSend = sessionName('send');
    CREATED.push(sessionForSend);
    await newSession({ name: sessionForSend, cwd: '/tmp', cmd: ['bash'] });
    // Wait briefly for bash to settle
    await Bun.sleep(300);
  });

  test('single-line send appears in capturePane', async () => {
    const marker = `UMBEL_SINGLE_${RUN_ID}`;
    await sendText(sessionForSend, `echo ${marker}`);
    await Bun.sleep(300);
    const output = await capturePane(sessionForSend, 50);
    expect(output).toContain(marker);
  });

  // tmux reads a leading dash as its own option and a closing `;` as the end of
  // its command.
  test('text that looks like tmux syntax arrives as typed', async () => {
    const name = sessionName('syntax');
    CREATED.push(name);
    await newSession({ name, cwd: '/tmp', cmd: ['cat'] });
    for (const text of ['-l is a flag', 'rm the file;', 'a \\; b;;', '--']) {
      await sendText(name, text);
      const echoed = async (): Promise<number> =>
        (await capturePane(name)).split('\n').filter((line) => line === text).length;
      for (let i = 0; i < 100 && (await echoed()) < 2; i++) await Bun.sleep(50);
      expect(`${text} x${await echoed()}`).toBe(`${text} x2`);
    }
  });

  // Every process on the machine can read another's command line.
  test('no text is on a command line, however short', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'umbel-tmux-argv-'));
    const path = process.env.PATH ?? '';
    const shim = join(dir, 'tmux');
    await writeFile(
      shim,
      `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "${dir}/argv"\nPATH="${path}" exec tmux "$@"\n`,
    );
    await chmod(shim, 0o755);
    process.env.PATH = `${dir}:${path}`;
    try {
      await sendText(sessionForSend, `: my-secret-${RUN_ID}`);
    } finally {
      process.env.PATH = path;
    }
    const argv = await readFile(join(dir, 'argv'), 'utf8');
    await rm(dir, { recursive: true, force: true });
    expect(argv).toContain('Enter');
    expect(argv).not.toContain('my-secret');
    for (let i = 0; i < 100 && !(await capturePane(sessionForSend)).includes('my-secret'); i++) {
      await Bun.sleep(50);
    }
    expect(await capturePane(sessionForSend)).toContain(`my-secret-${RUN_ID}`);
  });

  test('a worker argument ending in ; stays one argument', async () => {
    const name = sessionName('arg');
    CREATED.push(name);
    await newSession({ name, cwd: '/tmp', cmd: ['printf', '<%s>', 'one;', ';', 'two'] });
    const shown = async (): Promise<string> => (await capturePane(name)).trim();
    for (let i = 0; i < 100 && !(await shown()).includes('two'); i++) await Bun.sleep(50);
    expect(await shown()).toStartWith('<one;><;><two>');
  });

  test('multi-line send all lines appear in capturePane', async () => {
    const markerA = `UMBEL_MULTI_A_${RUN_ID}`;
    const markerB = `UMBEL_MULTI_B_${RUN_ID}`;
    await sendText(sessionForSend, `echo ${markerA}\necho ${markerB}`);
    await Bun.sleep(500);
    const output = await capturePane(sessionForSend, 100);
    expect(output).toContain(markerA);
    expect(output).toContain(markerB);
  });

  test('long text (>1000 chars) uses load-buffer path', async () => {
    const longText = `echo UMBEL_LONG_${RUN_ID}_${'x'.repeat(1010)}`;
    await sendText(sessionForSend, longText);
    await Bun.sleep(500);
    const output = await capturePane(sessionForSend, 50);
    expect(output).toContain(`UMBEL_LONG_${RUN_ID}`);
  });
});

describe('killSession', () => {
  test('kill is idempotent — no error if session already gone', async () => {
    const name = sessionName('kill');
    CREATED.push(name);
    await newSession({ name, cwd: '/tmp', cmd: ['bash'] });
    await killSession(name);
    expect(await hasSession(name)).toBe(false);
    // Second kill must not throw
    await expect(killSession(name)).resolves.toBeUndefined();
  });
});

describe('concurrent sends to different sessions', () => {
  test('sends do not collide', async () => {
    const nameA = sessionName('concA');
    const nameB = sessionName('concB');
    CREATED.push(nameA, nameB);
    await newSession({ name: nameA, cwd: '/tmp', cmd: ['bash'] });
    await newSession({ name: nameB, cwd: '/tmp', cmd: ['bash'] });
    await Bun.sleep(200);

    const markerA = `CONC_A_${RUN_ID}`;
    const markerB = `CONC_B_${RUN_ID}`;
    await Promise.all([sendText(nameA, `echo ${markerA}`), sendText(nameB, `echo ${markerB}`)]);
    await Bun.sleep(400);

    const [outA, outB] = await Promise.all([capturePane(nameA, 50), capturePane(nameB, 50)]);
    expect(outA).toContain(markerA);
    expect(outB).toContain(markerB);
    // Markers must not cross-contaminate
    expect(outA).not.toContain(markerB);
    expect(outB).not.toContain(markerA);
  });
});

describe('TmuxError on invalid operations', () => {
  test('capturePane on non-existent session throws TmuxError', async () => {
    await expect(capturePane(`no-such-session-${RUN_ID}`, 10)).rejects.toBeInstanceOf(TmuxError);
  });
});

// ---------------------------------------------------------------------------
// listSessions catch path — no server running
//
// This used to run `tmux kill-server`, which is not scoped to anything: it
// destroys every session on the default socket, so a test run would reap live
// workers belonging to other agents (and anyone else's tmux) on the same
// machine. It did exactly that, repeatedly, and cost three agents four runs to
// find. There is no safe way to kill a shared server, so this no longer kills
// anything: TMUX_TMPDIR points tmux at an empty socket dir where no server has
// ever run, which reaches the identical catch path with no blast radius.
// ---------------------------------------------------------------------------

describe('paneStates with no server', () => {
  test('returns [] when tmux server is not running', async () => {
    await Promise.all(CREATED.splice(0).map(safeKill));

    // Run the real adapter in a child, because Bun.spawn snapshots the
    // environment at startup: mutating process.env.TMUX_TMPDIR here would not
    // reach the tmux it shells out to, and the assertion would silently read
    // the machine's actual sessions instead of an empty socket.
    const isolated = await mkdtemp(join(tmpdir(), 'umbel-tmux-empty-'));
    const adapter = join(import.meta.dir, '../../src/adapters/tmux.ts');
    const proc = Bun.spawn(
      [
        'bun',
        '-e',
        `console.log(JSON.stringify([...await (await import(${JSON.stringify(adapter)})).paneStates()]))`,
      ],
      {
        env: { ...process.env, TMUX_TMPDIR: isolated },
        stdout: 'pipe',
        stderr: 'pipe',
      },
    );
    const out = await new Response(proc.stdout).text();
    await proc.exited;

    expect(JSON.parse(out.trim())).toEqual([]);
  });
});

// tmux resolves `-t name` by prefix when no session has exactly that name, so
// a lookup of a dead worker found a live one whose name it starts (umbel#154).
describe('a session target names exactly one session', () => {
  test('with only <name>b alive, <name> is found by nothing and killing it spares <name>b', async () => {
    const base = sessionName('pfx');
    const longer = `${base}b`;
    CREATED.push(longer);
    await newSession({ name: longer, cwd: '/tmp', cmd: ['bash'] });

    expect(await hasSession(base)).toBe(false);
    expect((await paneState(base)).exists).toBe(false);
    await expect(capturePane(base)).rejects.toThrow();
    await safeKill(base);

    expect(await hasSession(longer)).toBe(true);
  });
});
