import { afterAll, beforeAll, expect, test } from 'bun:test';
import { join } from 'node:path';
import type { Server } from 'bun';
import { smokeBench, smokeDescribe } from '../helpers.ts';

// claude's own names for a refused turn decide what `wait` says (umbel#207), and
// only the installed claude can say whether it still uses them. The model is a
// server that refuses everything, so this costs nobody a subscription.

smokeDescribe('claude', 'claude: a turn the provider refuses', () => {
  const b = smokeBench(['CLAUDE_CONFIG_DIR']);
  let model: Server<undefined>;
  let status = 0;

  beforeAll(async () => {
    const home = b.env.CLAUDE_CONFIG_DIR ?? '';
    await Bun.write(
      join(home, '.claude.json'),
      JSON.stringify({
        hasCompletedOnboarding: true,
        projects: { [b.cwd]: { hasTrustDialogAccepted: true } },
      }),
    );
    const error = { type: 'error', error: { type: 'invalid_request_error', message: 'REFUSED' } };
    model = Bun.serve({ port: 0, fetch: () => Response.json(error, { status }) });
    Object.assign(b.env, {
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${model.port}`,
      ANTHROPIC_AUTH_TOKEN: 'none',
    });
  });

  afterAll(() => model.stop(true));

  test.each([
    { status: 401, code: 126, reason: 'input' },
    { status: 402, code: 126, reason: 'input' },
    { status: 500, code: 122, reason: 'provider-error' },
  ])(
    '$status ends the wait with $reason',
    async ({ status: refusal, code, reason }) => {
      status = refusal;
      const name = `refused-${refusal}`;
      // claude tries ten times by default, waiting longer each time.
      const once = ['--env', 'CLAUDE_CODE_MAX_RETRIES=1'];
      const spawned = await b.umbel(['spawn', '--name', name, '--cwd', b.cwd, ...once]);
      expect(spawned).toMatchObject({ code: 0 });
      expect(await b.umbel(['send', name, 'Say OK'])).toMatchObject({ code: 0 });
      const waited = await b.umbel(['wait', name, '--timeout', '30s', '--json']);
      expect(waited.code).toBe(code);
      expect(waited.stdout).toContain(`"${reason}"`);
      expect(waited.stdout).toContain(String(refusal === 401 ? 'sign-in' : refusal));
    },
    60_000,
  );
});
