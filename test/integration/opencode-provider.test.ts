import { describe, expect, test } from 'bun:test';
import { eventMtime } from '../../src/adapters/state/index.ts';
import { send } from '../../src/operations/send/send.ts';
import { read } from '../../src/operations/views/read.ts';
import { status } from '../../src/operations/views/status.ts';
import { waitFor } from '../../src/operations/wait/wait.ts';
import { bench } from '../support/bench.ts';
import { spawnFake } from '../support/fakes.ts';

const at = bench();
const name = 'worker';

// What `opencode export` prints, cut down: the assistant message carries the model
// that answered and its tokens (info.modelID / info.tokens).
const EXPORT = JSON.stringify({
  info: { id: 'ses_fake123', model: { id: 'big-pickle', providerID: 'opencode' } },
  messages: [
    { info: { role: 'user' }, parts: [{ type: 'text', text: 'hello' }] },
    {
      info: {
        role: 'assistant',
        finish: 'stop',
        time: { completed: 1 },
        modelID: 'deepseek/deepseek-v4-pro',
        tokens: { input: 5, output: 3 },
      },
      parts: [
        { type: 'step-start' },
        { type: 'text', text: 'OPENCODE_OK', time: { start: 0, end: 1 } },
        { type: 'step-finish', reason: 'stop', tokens: { input: 5, output: 3 }, cost: 0 },
      ],
    },
  ],
});

// The fake CLI answers prompts; its export is given here, so no test asks an
// opencode installed on the machine about its own sessions.
const deps = {
  exec: {
    run: async (argv: readonly string[]): Promise<string> => {
      if (argv[0] === 'opencode' && argv[1] === 'export') return EXPORT;
      throw new Error(`unexpected argv: ${argv.join(' ')}`);
    },
  },
};

describe('opencode provider', () => {
  test('a turn ends on the stop file, and read gives the text of the export', async () => {
    const { env } = at;
    const session = await spawnFake(at, { name, provider: 'opencode' });
    expect(session.provider).toBe('opencode');

    const { sinceMtime } = await send({ name, prompt: 'hello opencode', env });
    const result = await waitFor({ name, sinceMtime, env, timeoutMs: 30_000, deps });
    expect(result).toMatchObject({ stopped: true, reason: 'stop' });
    expect(await eventMtime(name, 'stop', env)).toBeGreaterThan(sinceMtime);

    expect((await read({ name, env, deps })).text).toBe('OPENCODE_OK');

    // umbel#69: the spawn named no model, and the export records one.
    const [entry] = await status({ name, env, deps });
    expect(entry?.model).toBeUndefined();
    expect(entry?.reportedModel).toBe('deepseek/deepseek-v4-pro');
  });
});
