import { afterEach, describe, expect, test } from 'bun:test';
import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discoverSessionJsonl, discoverTranscript, encodeCwd } from '../../src/adapters/jsonl.ts';
import { SessionDeadError } from '../../src/core/errors.ts';

let tmpDir: string;

afterEach(async () => {
  if (tmpDir) {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

async function setup(): Promise<string> {
  tmpDir = await mkdtemp(join(tmpdir(), 'umbel-jsonl-test-'));
  return tmpDir;
}

// ---------------------------------------------------------------------------
// Fixture builders
// ---------------------------------------------------------------------------

function makeAssistantLine(text: string, stopReason: string | null = null): string {
  return JSON.stringify({
    parentUuid: 'abc',
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [{ type: 'text', text }],
      stop_reason: stopReason,
    },
    uuid: 'uuid1',
    timestamp: new Date().toISOString(),
  });
}

// ---------------------------------------------------------------------------
// encodeCwd
// ---------------------------------------------------------------------------

describe('encodeCwd', () => {
  test('replaces slashes and spaces with dashes', () => {
    expect(encodeCwd('/Users/you/code/x')).toBe('-Users-you-code-x');
  });

  test('leading slash becomes leading dash', () => {
    expect(encodeCwd('/home/user')).toBe('-home-user');
  });

  test('alphanumeric chars are preserved', () => {
    expect(encodeCwd('/Users/abc123')).toBe('-Users-abc123');
  });

  test('existing dashes pass through', () => {
    // Per findings Q8: replace non-alphanumeric with '-'
    // A dash IS non-alphanumeric so it maps to '-' (same char — idempotent for dashes)
    expect(encodeCwd('/Users/x/y-z')).toBe('-Users-x-y-z');
  });

  test('double slashes produce double dashes', () => {
    expect(encodeCwd('/a//b')).toBe('-a--b');
  });

  test('empty string returns empty string', () => {
    expect(encodeCwd('')).toBe('');
  });
});

// ---------------------------------------------------------------------------
// discoverSessionJsonl
// ---------------------------------------------------------------------------

describe('discoverSessionJsonl', () => {
  async function projectFolder(cwd: string): Promise<{ root: string; folder: string }> {
    const dir = await setup();
    const root = join(dir, 'projects');
    const folder = join(root, encodeCwd(cwd));
    await mkdir(folder, { recursive: true });
    return { root, folder };
  }

  test("finds the file named by the worker's session id", async () => {
    const { root, folder } = await projectFolder('/test/cwd');
    const jsonlPath = join(folder, 'session-abc.jsonl');
    await writeFile(jsonlPath, `${makeAssistantLine('hello', 'end_turn')}\n`);

    const found = await discoverSessionJsonl({
      sessionName: 'test',
      cwd: '/test/cwd',
      workerSession: 'session-abc',
      projectsRoot: root,
      timeoutMs: 3000,
    });
    expect(found).toBe(jsonlPath);
  });

  // Every session started in one cwd shares the folder: the newest file there
  // can be another worker's.
  test("returns the worker's own file while another session's is newer", async () => {
    const { root, folder } = await projectFolder('/multi/cwd');
    const mine = join(folder, 'mine.jsonl');
    await writeFile(mine, `${makeAssistantLine('mine', 'end_turn')}\n`);
    await Bun.sleep(20);
    await writeFile(join(folder, 'other.jsonl'), `${makeAssistantLine('other', 'end_turn')}\n`);

    const found = await discoverSessionJsonl({
      sessionName: 'test',
      cwd: '/multi/cwd',
      workerSession: 'mine',
      projectsRoot: root,
      timeoutMs: 3000,
    });
    expect(found).toBe(mine);
  });

  test("throws SessionDeadError when only another session's file exists", async () => {
    const { root, folder } = await projectFolder('/shared/cwd');
    await writeFile(join(folder, 'other.jsonl'), `${makeAssistantLine('other', 'end_turn')}\n`);

    await expect(
      discoverSessionJsonl({
        sessionName: 'test',
        cwd: '/shared/cwd',
        workerSession: 'mine',
        projectsRoot: root,
        timeoutMs: 300,
      }),
    ).rejects.toBeInstanceOf(SessionDeadError);
  });

  test('throws SessionDeadError after timeout when no file appears', async () => {
    const dir = await setup();
    await expect(
      discoverSessionJsonl({
        sessionName: 'dead-session',
        cwd: '/no/such/project',
        workerSession: 'mine',
        projectsRoot: join(dir, 'projects'),
        timeoutMs: 300,
      }),
    ).rejects.toBeInstanceOf(SessionDeadError);
  });
});

// ---------------------------------------------------------------------------
// discoverTranscript — a provider-described search below a directory tree
// ---------------------------------------------------------------------------

// belongs matches the worker's session id: workers in one cwd share every
// other field of the first line.
function makeSearch(root: string) {
  return {
    dirs: [root],
    depth: 3,
    prefix: 'rollout-',
    suffix: '.jsonl',
    belongs: (firstLine: string, workerSession: string): boolean => {
      const record = JSON.parse(firstLine) as { payload?: { id?: string } };
      return record.payload?.id === workerSession;
    },
  };
}

function sessionMeta(id: string, cwd: string): string {
  return `${JSON.stringify({ payload: { id, cwd } })}\n`;
}

describe('discoverTranscript', () => {
  test('finds a rollout nested in year/month/day and skips a newer one of another worker in the same cwd', async () => {
    const dir = await setup();
    const cwd = realpathSync(dir);
    const root = join(dir, 'sessions');
    const day = join(root, '2026', '10', '22');
    await mkdir(day, { recursive: true });

    const sinceMs = Date.now() - 1000;
    const mine = join(day, 'rollout-mine.jsonl');
    await writeFile(mine, sessionMeta('mine', cwd));
    await Bun.sleep(20);
    // Newer, same cwd, but another worker's session.
    await writeFile(join(day, 'rollout-other.jsonl'), sessionMeta('other', cwd));
    await Bun.sleep(20);
    // Newer still, but not a rollout file.
    await writeFile(join(day, 'notes.jsonl'), sessionMeta('mine', cwd));

    const found = await discoverTranscript({
      sessionName: 'test',
      sinceMs,
      workerSession: 'mine',
      search: makeSearch(root),
      timeoutMs: 1000,
    });
    expect(found).toBe(mine);
  });

  test('ignores files created before sinceMs', async () => {
    const dir = await setup();
    const root = join(dir, 'sessions');
    await mkdir(join(root, '2026', '10', '22'), { recursive: true });
    const path = join(root, '2026', '10', '22', 'rollout-old.jsonl');
    await writeFile(path, sessionMeta('mine', realpathSync(dir)));

    await expect(
      discoverTranscript({
        sessionName: 'test',
        sinceMs: Date.now() + 10_000,
        workerSession: 'mine',
        search: makeSearch(root),
        timeoutMs: 0,
      }),
    ).rejects.toBeInstanceOf(SessionDeadError);
  });

  test("throws SessionDeadError when only another worker's rollout matches the cwd", async () => {
    const dir = await setup();
    const root = join(dir, 'sessions');
    const day = join(root, '2026', '10', '22');
    await mkdir(day, { recursive: true });
    await writeFile(join(day, 'rollout-other.jsonl'), sessionMeta('other', realpathSync(dir)));

    await expect(
      discoverTranscript({
        sessionName: 'test',
        sinceMs: Date.now() - 1000,
        workerSession: 'mine',
        search: makeSearch(root),
        timeoutMs: 0,
      }),
    ).rejects.toBeInstanceOf(SessionDeadError);
  });

  test('does not walk past the declared depth', async () => {
    const dir = await setup();
    const root = join(dir, 'sessions');
    const tooDeep = join(root, '2026', '10', '22', 'nested');
    await mkdir(tooDeep, { recursive: true });
    await writeFile(join(tooDeep, 'rollout-deep.jsonl'), sessionMeta('mine', realpathSync(dir)));

    await expect(
      discoverTranscript({
        sessionName: 'test',
        sinceMs: Date.now() - 1000,
        workerSession: 'mine',
        search: makeSearch(root),
        timeoutMs: 0,
      }),
    ).rejects.toBeInstanceOf(SessionDeadError);
  });
});
