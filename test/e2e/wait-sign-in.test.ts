import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { bench } from '../support/bench.ts';
import { umbel } from '../support/cli.ts';
import { FIXTURES } from '../support/fakes.ts';
import { bareSession } from '../support/session.ts';

// umbel#105 through the CLI a conductor calls: a worker on its CLI's sign-in
// screen ends `wait --json` as input (exit 126), and the JSON says it is a
// sign-in. The MCP face carried inputReason; the CLI's JSON did not.

const at = bench();
const SIGN_IN = join(FIXTURES, 'sign-in/gemini-0.46.0-sign-in.txt');

describe('umbel wait --json on a worker at its sign-in screen', () => {
  test('exits 126 with inputReason sign-in and the line', async () => {
    const shows = ['bash', '-c', `cat '${SIGN_IN}'; exec sleep 60`];
    await bareSession('signin', at.env, shows, { provider: 'gemini' });

    const waited = await umbel(['wait', '--json', '--timeout', '30s', 'signin'], at.env);

    expect(waited.code).toBe(126);
    expect(JSON.parse(waited.stdout)).toMatchObject({
      reason: 'input',
      inputReason: 'sign-in',
      message: expect.stringContaining('How would you like to authenticate for this project?'),
    });
  });
});
