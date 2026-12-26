import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// umbel#204: a claude that cannot reach its credentials opens as usual and refuses
// the first prompt. It fires no stop, and a minute later the notification of an
// idle worker, so the caller was told of a question nobody had asked. The refusal
// is the entry 2.1.358 wrote to its transcript.

const MAIN = join(import.meta.dir, '../../src/main.ts');
const FIXTURES = join(import.meta.dir, '../fixtures');

let root = '';
let env: Record<string, string> = {};

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'umbel-signed-out-'));
  const cwd = join(root, 'cwd');
  await mkdir(cwd);
  env = {
    UMBEL_STATE: join(root, 'state'),
    UMBEL_CLAUDE_BIN: join(FIXTURES, 'fake-claude.sh'),
    FAKE_CLAUDE_JSONL_DIR: join(root, 'transcripts'),
    FAKE_CLAUDE_REFUSED: join(FIXTURES, 'error/claude-2.1.358-signed-out.jsonl'),
  };
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

test('umbel -p says that claude is not signed in, in its own words', async () => {
  const proc = Bun.spawn(
    [
      ...['bun', 'run', MAIN, '-p', 'say ready', '--cwd', join(root, 'cwd'), '--timeout', '20s'],
      ...['--env', 'FAKE_CLAUDE_JSONL_DIR', '--env', 'FAKE_CLAUDE_REFUSED'],
    ],
    { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: { ...process.env, ...env } },
  );
  const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);

  expect(stderr).toContain('sign in: "Not logged in · Please run /login"');
  expect(code).toBe(126);
}, 60_000);
