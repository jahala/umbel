import { beforeEach, describe, expect, test } from 'bun:test';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ensureGlobalHooks } from '../../src/adapters/hooks/install.ts';
import { eventPath, eventsDir } from '../../src/adapters/state/index.ts';
import { OpenCodeProvider } from '../../src/core/providers/opencode.ts';
import { bench } from '../support/bench.ts';
import { withEnv } from '../support/cli.ts';
import { filesWithTheSecret, PLANTED_SECRET } from '../support/secret.ts';

// The plugin umbel gives opencode, loaded from a file as opencode loads it and
// handed the events opencode sends. It is installed for every opencode the user
// runs, so what it does outside a worker matters as much as what it does in one.

type Plugin = { event: (input: { event: unknown }) => Promise<void> };

const at = bench();
const worker = 'worker';
let plugin: Plugin;

beforeEach(async () => {
  const file = join(at.root, 'plugin.ts');
  await writeFile(file, OpenCodeProvider.globalPlugin?.content ?? '');
  plugin = await ((await import(file)) as { Plugin: () => Promise<Plugin> }).Plugin();
  await ensureGlobalHooks(at.env);
});
const status = (sessionID: string | undefined, type: string) => ({
  type: 'session.status',
  properties: { sessionID, status: { type } },
});
const permission = (sessionID: string, title = 'Run rm') => ({
  type: 'permission.updated',
  properties: { sessionID, type: 'bash', title },
});

// The plugin reads whose worker it is in from opencode's own environment.
const send = (...events: unknown[]): Promise<void> => sendIn({}, ...events);
const sendIn = (env: Record<string, undefined>, ...events: unknown[]): Promise<void> =>
  withEnv({ ...at.env, UMBEL_SESSION_ID: worker, ...env }, async () => {
    for (const event of events) await plugin.event({ event });
  });
const written = async (): Promise<string[]> =>
  (await readdir(eventsDir(worker, at.env)).catch(() => [])).sort();
const readEvent = (event: Parameters<typeof eventPath>[1]): Promise<string> =>
  readFile(eventPath(worker, event, at.env), 'utf8');
describe('the opencode plugin', () => {
  test('writes nothing for an opencode the user runs', async () => {
    for (const absent of ['UMBEL_STATE', 'UMBEL_SESSION_ID']) {
      const events = [status('ses_a', 'busy'), status('ses_a', 'idle'), permission('ses_a')];
      await sendIn({ [absent]: undefined }, ...events);
    }
    expect(await readdir(at.state)).toEqual(['hooks']);
  });

  test('marks the start of a turn, a question and the end of the turn', async () => {
    await send(status('ses_a', 'busy'));
    expect(await written()).toEqual(['log', 'turn-start', 'worker-session']);
    await send(permission('ses_a'));
    expect(JSON.parse(await readEvent('notification'))).toMatchObject({
      notification_type: 'permission',
      message: 'Run rm',
      tool_name: 'bash',
    });
    expect(await written()).not.toContain('stop');
    await send(status('ses_a', 'idle'));
    expect(await written()).toContain('stop');
    expect(await readEvent('session-id')).toBe('ses_a');
  });

  test('records what is asked without the secrets in it', async () => {
    await send(status('ses_a', 'busy'), permission('ses_a', `Run curl -u me:${PLANTED_SECRET}`));
    expect(JSON.parse(await readEvent('notification'))).toMatchObject({
      message: 'Run curl -u me:[REDACTED]',
    });
    expect(await filesWithTheSecret(at.root)).toEqual([]);
  });

  // An opencode the worker starts loads the same plugin with the same variables
  // (umbel#118), and an event that names no session cannot be shown to be the
  // worker's (umbel#160).
  test('acts only for the first session it saw', async () => {
    await send(status('ses_own', 'busy'));
    const before = await written();
    await send(status('ses_nested', 'idle'), permission('ses_nested'), status(undefined, 'idle'));
    expect(await written()).toEqual(before);
    expect(await readEvent('worker-session')).toBe('ses_own');
  });

  test('ignores events it does not know, whatever their shape', async () => {
    await send(status('ses_a', 'busy'));
    const before = await written();
    await send({}, null, { type: 'message.updated' }, status('ses_a', 'retry'));
    expect(await written()).toEqual(before);
  });
});
