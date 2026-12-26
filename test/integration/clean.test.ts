import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listSessionNames } from '../../src/adapters/state/index.ts';
import { killSession } from '../../src/adapters/tmux.ts';
import { UmbelUsageError } from '../../src/core/errors.ts';
import { ProviderNameSchema } from '../../src/core/session.ts';
import { spawn } from '../../src/operations/spawn/spawn.ts';
import { status } from '../../src/operations/views/status.ts';

// A worker that is given none of the person's own instructions (umbel#210). What
// claude makes of the flags is tried on the real one; see docs/providers.md.

const FAKE_CLAUDE = join(import.meta.dir, '../fixtures/fake-claude.sh');

let state = '';
let env: Record<string, string> = {};

beforeEach(async () => {
  state = await mkdtemp(join(tmpdir(), 'umbel-clean-'));
  env = { UMBEL_STATE: state };
});

afterEach(async () => {
  await rm(state, { recursive: true, force: true });
});

describe('spawn --clean', () => {
  // A worker that only seemed clean would spoil the result it was started for.
  test.each(ProviderNameSchema.options.filter((name) => name !== 'claude'))(
    'is refused for %s, before anything is made',
    async (provider) => {
      const wanted = spawn({ name: 'clean', cwd: state, provider, clean: true, env });
      await expect(wanted).rejects.toThrow(UmbelUsageError);
      await expect(wanted).rejects.toThrow(`--clean is not supported by provider '${provider}'`);
      expect(await listSessionNames(env)).toEqual([]);
    },
  );

  test('is on the record of the session, so a caller can tell', async () => {
    try {
      await spawn({ name: 'clean', cwd: state, bin: FAKE_CLAUDE, clean: true, env });
      await spawn({ name: 'usual', cwd: state, bin: FAKE_CLAUDE, env });
      const sessions = await status({ env });
      expect(sessions.map(({ name, clean }) => [String(name), clean]).sort()).toEqual([
        ['clean', true],
        ['usual', false],
      ]);
    } finally {
      await Promise.all(['clean', 'usual'].map((name) => killSession(name, env)));
    }
  });
});
