import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureGlobalHooks } from '../../src/adapters/hooks/install.ts';
import { OpenCodeProvider } from '../../src/core/providers/opencode.ts';
import { filesWithTheSecret, PLANTED_SECRET } from '../support/secret.ts';

// The plugin umbel gives opencode, loaded from a file as opencode loads it and
// handed the events opencode sends. It is installed for every opencode the user
// runs, so what it does outside a worker matters as much as what it does in one.

type Plugin = { event: (input: { event: unknown }) => Promise<void> };

const saved = { state: process.env.UMBEL_STATE, session: process.env.UMBEL_SESSION_ID };
const put = (name: string, value: string | undefined): void => {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
};

let root = '';
let plugin: Plugin;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'umbel-oc-plugin-'));
  const file = join(root, 'plugin.ts');
  await writeFile(file, OpenCodeProvider.globalPlugin?.content ?? '');
  plugin = await ((await import(file)) as { Plugin: () => Promise<Plugin> }).Plugin();
  put('UMBEL_STATE', root);
  put('UMBEL_SESSION_ID', 'worker');
  await ensureGlobalHooks({ UMBEL_STATE: root });
});

afterEach(async () => {
  put('UMBEL_STATE', saved.state);
  put('UMBEL_SESSION_ID', saved.session);
  await rm(root, { recursive: true, force: true });
});

const status = (sessionID: string | undefined, type: string) => ({
  type: 'session.status',
  properties: { sessionID, status: { type } },
});
const permission = (sessionID: string, title = 'Run rm') => ({
  type: 'permission.updated',
  properties: { sessionID, type: 'bash', title },
});

const send = async (...events: unknown[]): Promise<void> => {
  for (const event of events) await plugin.event({ event });
};
const dir = (): string => join(root, 'sessions', 'worker', 'events');
const written = async (): Promise<string[]> => (await readdir(dir()).catch(() => [])).sort();

describe('the opencode plugin', () => {
  test('writes nothing for an opencode the user runs', async () => {
    for (const absent of ['UMBEL_STATE', 'UMBEL_SESSION_ID']) {
      const value = process.env[absent];
      put(absent, undefined);
      await send(status('ses_a', 'busy'), status('ses_a', 'idle'), permission('ses_a'));
      put(absent, value);
    }
    expect((await readdir(root)).sort()).toEqual(['hooks', 'plugin.ts']);
  });

  test('marks the start of a turn, a question and the end of the turn', async () => {
    await send(status('ses_a', 'busy'));
    expect(await written()).toEqual(['log', 'turn-start', 'worker-session']);
    await send(permission('ses_a'));
    expect(JSON.parse(await readFile(join(dir(), 'notification'), 'utf8'))).toMatchObject({
      notification_type: 'permission',
      message: 'Run rm',
      tool_name: 'bash',
    });
    expect(await written()).not.toContain('stop');
    await send(status('ses_a', 'idle'));
    expect(await written()).toContain('stop');
    expect(await readFile(join(dir(), 'session-id'), 'utf8')).toBe('ses_a');
  });

  test('records what is asked without the secrets in it', async () => {
    await send(status('ses_a', 'busy'), permission('ses_a', `Run curl -u me:${PLANTED_SECRET}`));
    expect(JSON.parse(await readFile(join(dir(), 'notification'), 'utf8'))).toMatchObject({
      message: 'Run curl -u me:[REDACTED]',
    });
    expect(await filesWithTheSecret(root)).toEqual([]);
  });

  // An opencode the worker starts loads the same plugin with the same variables
  // (umbel#118), and an event that names no session cannot be shown to be the
  // worker's (umbel#160).
  test('acts only for the first session it saw', async () => {
    await send(status('ses_own', 'busy'));
    const before = await written();
    await send(status('ses_nested', 'idle'), permission('ses_nested'), status(undefined, 'idle'));
    expect(await written()).toEqual(before);
    expect(await readFile(join(dir(), 'worker-session'), 'utf8')).toBe('ses_own');
  });

  test('ignores events it does not know, whatever their shape', async () => {
    await send(status('ses_a', 'busy'));
    const before = await written();
    await send({}, null, { type: 'message.updated' }, status('ses_a', 'retry'));
    expect(await written()).toEqual(before);
  });
});
