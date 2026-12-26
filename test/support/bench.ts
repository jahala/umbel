import { afterAll, afterEach, beforeAll, beforeEach } from 'bun:test';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { killSession } from '../../src/adapters/tmux.ts';
import { socketOf } from './test-run.ts';
import { listSessions } from './tmux.ts';

// Named here, and never taken from the environment: a test that lost the pin of
// test/setup.ts had this clean-up end the workers on the person's own server.
const OWN_SERVER = { UMBEL_TMUX_SOCKET: socketOf(process.pid) };

// Where a test works. Read it inside a test or a hook: before that it is empty.
export interface Bench {
  // Holds the two below, and whatever else the test writes.
  root: string;
  // umbel's state root. umbel makes it.
  state: string;
  // A directory for workers to work in.
  cwd: string;
  env: { UMBEL_STATE: string };
}

// Gives each test of a file, or a whole `describe`, a folder of its own. After it
// every worker on the run's tmux server is ended and the folder goes. Tests run one
// after the other, so each of those workers is that test's, named in its list or not.
export function bench(life: 'test' | 'describe' = 'test'): Bench {
  const at: Bench = { root: '', state: '', cwd: '', env: { UMBEL_STATE: '' } };
  const [open, close] = life === 'test' ? [beforeEach, afterEach] : [beforeAll, afterAll];
  open(async () => {
    at.root = await realpath(await mkdtemp(join(tmpdir(), 'umbel-bench-')));
    at.state = join(at.root, 'state');
    at.cwd = join(at.root, 'work');
    at.env = { UMBEL_STATE: at.state };
    await mkdir(at.cwd);
  });
  close(async () => {
    await Promise.all(
      (await listSessions(OWN_SERVER)).map((name) => killSession(name, OWN_SERVER)),
    );
    await rm(at.root, { recursive: true, force: true, maxRetries: 5 });
  });
  return at;
}
