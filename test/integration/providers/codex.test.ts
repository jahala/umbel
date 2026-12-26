import { beforeEach, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { copyFile, lstat, mkdir, readFile, readlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { eventPath, readMeta, sessionDir } from '../../../src/adapters/state/index.ts';
import { CodexProvider } from '../../../src/core/providers/codex.ts';
import type { Session } from '../../../src/core/session.ts';
import { kill } from '../../../src/operations/cleanup/kill.ts';
import { defaultDeps } from '../../../src/operations/deps.ts';
import { send } from '../../../src/operations/send/send.ts';
import type { SpawnOpts } from '../../../src/operations/spawn/spawn.ts';
import { transcriptPath } from '../../../src/operations/transcript.ts';
import { status } from '../../../src/operations/views/status.ts';
import { waitFor } from '../../../src/operations/wait/wait.ts';
import { bench } from '../../support/bench.ts';
import { FIXTURES, spawnFake } from '../../support/fakes.ts';

// codex delivers hooks via a global $CODEX_HOME/hooks.json: a project
// .codex/hooks.json is silently ignored inside linked git worktrees. umbel
// points the worker at <state>/codex-home and populates it from the person's own
// CODEX_HOME (auth.json symlink + config.toml copy).

const at = bench();
let theirs = '';
const shared = (file: string): string => join(at.state, 'codex-home', file);

beforeEach(async () => {
  theirs = join(at.root, 'their-codex');
  await mkdir(theirs);
  await writeFile(join(theirs, 'auth.json'), '{"OPENAI_API_KEY":"fake"}');
  await writeFile(join(theirs, 'config.toml'), 'model = "fake-model"\n');
});

const spawnCodex = (opts: Partial<SpawnOpts> = {}): Promise<Session> =>
  spawnFake(at, { provider: 'codex', env: { CODEX_HOME: theirs }, ...opts });

describe('codex-provider — CODEX_HOME hook delivery', () => {
  test('spawn writes hooks.json into the codex-home, never the worker cwd', async () => {
    await spawnCodex();
    expect(existsSync(shared('hooks.json'))).toBe(true);
    expect(existsSync(join(at.cwd, '.codex', 'hooks.json'))).toBe(false);
  });

  test('hooks.json content references umbel stop.sh', async () => {
    await spawnCodex();
    const command = join(at.state, 'hooks', 'stop.sh');
    expect(JSON.parse(await readFile(shared('hooks.json'), 'utf8'))).toMatchObject({
      hooks: { Stop: [{ hooks: [{ type: 'command', command }] }] },
    });
  });

  test('auth.json is symlinked from the user CODEX_HOME (no secret copy)', async () => {
    await spawnCodex();
    expect((await lstat(shared('auth.json'))).isSymbolicLink()).toBe(true);
    expect(await readlink(shared('auth.json'))).toBe(join(theirs, 'auth.json'));
  });

  test('config.toml is copied from the user CODEX_HOME (carries model/endpoint)', async () => {
    await spawnCodex();
    expect(await readFile(shared('config.toml'), 'utf8')).toContain('fake-model');
  });
});

// ---------------------------------------------------------------------------
// End-to-end turn: send → stop fires → transcript readable
// (fake-codex.sh fires the hook directly, so this is agnostic to CODEX_HOME)
// ---------------------------------------------------------------------------

describe('codex-provider — end-to-end turn', () => {
  test('send prompt → Stop hook fires → the answer is in the transcript it named', async () => {
    const { name } = await spawnCodex();
    const { sinceMtime } = await send({ name, prompt: 'parse me please', env: at.env });
    const result = await waitFor({ name, sinceMtime, env: at.env, timeoutMs: 30_000 });
    expect(result).toMatchObject({ stopped: true, reason: 'stop' });

    const transcript = await transcriptPath(name, defaultDeps, at.env);
    expect(CodexProvider.parseTranscript(await readFile(transcript, 'utf8'))).toContain(
      'Response to: parse me please',
    );
  });
});

// ---------------------------------------------------------------------------
// The codex-home is SHARED infra: not per-session, survives kill
// ---------------------------------------------------------------------------

describe('codex-provider — shared codex-home lifecycle', () => {
  test('kill leaves the shared codex-home in place (other workers depend on it)', async () => {
    const { name } = await spawnCodex();
    expect(existsSync(shared('hooks.json'))).toBe(true);

    await kill({ name, purge: true, env: at.env });

    expect(existsSync(sessionDir(name, at.env))).toBe(false);
    expect(existsSync(shared('hooks.json'))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// provider=codex is recorded in meta.json
// ---------------------------------------------------------------------------

describe('codex-provider — session meta', () => {
  test('meta.json records provider as codex, and the model when supplied', async () => {
    const { name } = await spawnCodex({ model: 'o4-mini' });
    expect(await readMeta(name, at.env)).toMatchObject({ provider: 'codex', model: 'o4-mini' });
  });

  // When the spawn names no model, the rollout is the only place the model is
  // written down. A listed worker with MODEL `—` reads as a failed spawn
  // (umbel#69). The transcript here is a real 0.154.0 rollout.
  test('status reports the model the rollout records', async () => {
    const { name } = await spawnCodex();
    const rollout = join(at.root, 'recorded-rollout.jsonl');
    await copyFile(join(FIXTURES, 'codex-0.154-rollout.jsonl'), rollout);
    await writeFile(eventPath(name, 'transcript-path', at.env), rollout);

    const [entry] = await status({ name, env: at.env });
    expect(entry?.model).toBeUndefined();
    expect(entry?.reportedModel).toBe('gpt-5.6-sol');
  });
});
