import { describe, expect, test } from 'bun:test';
import { listSessionNames } from '../../src/adapters/state/index.ts';
import { UmbelUsageError } from '../../src/core/errors.ts';
import { ProviderNameSchema } from '../../src/core/session.ts';
import { spawn } from '../../src/operations/spawn/spawn.ts';
import { status } from '../../src/operations/views/status.ts';
import { bench } from '../support/bench.ts';
import { spawnFake } from '../support/fakes.ts';

// A worker that is given none of the person's own instructions (umbel#210). What
// claude makes of the flags is tried on the real one; see docs/providers.md.

const at = bench();

describe('spawn --clean', () => {
  // A worker that only seemed clean would spoil the result it was started for.
  test.each(ProviderNameSchema.options.filter((name) => name !== 'claude'))(
    'is refused for %s, before anything is made',
    async (provider) => {
      const wanted = spawn({ name: 'clean', cwd: at.cwd, provider, clean: true, env: at.env });
      await expect(wanted).rejects.toThrow(UmbelUsageError);
      await expect(wanted).rejects.toThrow(`--clean is not supported by provider '${provider}'`);
      expect(await listSessionNames(at.env)).toEqual([]);
    },
  );

  test('is on the record of the session, so a caller can tell', async () => {
    await spawnFake(at, { name: 'clean', clean: true });
    await spawnFake(at, { name: 'usual' });
    const sessions = await status({ env: at.env });
    expect(sessions.map(({ name, clean }) => [String(name), clean]).sort()).toEqual([
      ['clean', true],
      ['usual', false],
    ]);
  });
});
