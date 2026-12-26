import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { sessionDir } from '../../src/adapters/state/index.ts';
import { ProviderNotSignedInError } from '../../src/core/errors.ts';
import { spawn } from '../../src/operations/spawn/spawn.ts';
import { bench } from '../support/bench.ts';
import { FIXTURES, fakeOpts } from '../support/fakes.ts';
import { hasSession } from '../support/tmux.ts';

const at = bench();

// umbel#105: a worker whose CLI opened on its sign-in screen was reported
// spawned, and every wait on it ran to its deadline. It is refused at spawn,
// with the screen's line, and leaves nothing behind.
describe('spawn: a CLI at its sign-in screen', () => {
  test('is refused, naming the line, and leaves no session behind', async () => {
    const name = 'signin';
    const err = await spawn(
      fakeOpts(at, {
        name,
        env: { FAKE_CLAUDE_SIGN_IN: join(FIXTURES, 'sign-in/claude-2.1.276-login.txt') },
      }),
    ).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ProviderNotSignedInError);
    expect((err as Error).message).toContain('Select login method:');
    expect(await hasSession(name)).toBe(false);
    expect(existsSync(sessionDir(name, at.env))).toBe(false);
  });
});
