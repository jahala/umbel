import { beforeEach, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, stat, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ensureGlobalHooks } from '../../../src/adapters/hooks/install.ts';
import { eventMtime, eventPath, eventsDir } from '../../../src/adapters/state/index.ts';
import { OpenCodeProvider } from '../../../src/core/providers/opencode.ts';
import plugin from '../../../src/core/providers/opencode-plugin.js' with { type: 'text' };
import { send } from '../../../src/operations/send/send.ts';
import { read } from '../../../src/operations/views/read.ts';
import { status } from '../../../src/operations/views/status.ts';
import { waitFor } from '../../../src/operations/wait/wait.ts';
import { bench } from '../../support/bench.ts';
import { withEnv } from '../../support/cli.ts';
import { spawnFake } from '../../support/fakes.ts';
import { filesWithTheSecret, PLANTED_SECRET } from '../../support/secret.ts';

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

describe('the plugin umbel gives opencode', () => {
  // The plugin umbel gives opencode, loaded from a file as opencode loads it and
  // handed the events opencode sends. It is installed for every opencode the user
  // runs, so what it does outside a worker matters as much as what it does in one.

  type Plugin = { event: (input: { event: unknown }) => Promise<void> };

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
});

/**
 * umbel's opencode plugin has one home, opencode's own plugin directory
 * (umbel#124), and the user's opencode.jsonc is never read or written, whatever
 * is in it (umbel#53). Drives the real spawn against fake-opencode.sh, with
 * XDG_CONFIG_HOME and UMBEL_STATE under a tmp dir.
 */
describe('where the plugin lies, and the config it leaves alone', () => {
  const PLUGIN_FILE = 'opencode-stop.ts';
  const USER_PLUGIN = '/home/user/.config/opencode/my-plugin.ts';
  const COMMENTED = `/* hand-edited */
{
  "plugin": ["${USER_PLUGIN}",],
  "model": "ollama/some-model", // pinned
}
`;
  // A missing comma between members: not JSONC at all.
  const BROKEN = `{ "model": "ollama/some-model" "provider": {} }`;

  let xdg = '';
  let config = '';
  let plugins = '';

  beforeEach(async () => {
    xdg = join(at.root, 'xdg');
    config = join(xdg, 'opencode', 'opencode.jsonc');
    plugins = join(xdg, 'opencode', 'plugin');
    await mkdir(plugins, { recursive: true });
  });

  const spawnOpencode = (name: string, state = at.state) =>
    spawnFake(at, {
      provider: 'opencode',
      name,
      env: { UMBEL_STATE: state, XDG_CONFIG_HOME: xdg },
    });
  const installed = (): Promise<string> => readFile(join(plugins, PLUGIN_FILE), 'utf8');

  describe('the umbel opencode plugin', () => {
    test.each([
      ['commented', COMMENTED],
      ['unparsable', BROKEN],
    ])('two state roots share one plugin file and leave a %s config alone', async (_, text) => {
      await writeFile(config, text);
      const past = new Date(Date.now() - 60_000);
      await utimes(config, past, past);
      const { mtimeMs } = await stat(config);

      await spawnOpencode('a');
      await spawnOpencode('b', join(at.root, 'state-b'));

      expect(await readFile(config, 'utf8')).toBe(text);
      expect((await stat(config)).mtimeMs).toBe(mtimeMs);
      expect(await readdir(plugins)).toEqual([PLUGIN_FILE]);
      expect(await installed()).toBe(plugin);
    });

    test('another version of the plugin is replaced', async () => {
      const older = '// an older umbel, without the session guard\n';
      await writeFile(join(plugins, PLUGIN_FILE), older);
      await spawnOpencode('d');
      expect(await installed()).toBe(plugin);
    });

    test('with no config, spawn writes the plugin and creates no opencode.jsonc', async () => {
      await spawnOpencode('e');
      expect(await installed()).toBe(plugin);
      expect(existsSync(config)).toBe(false);
    });
  });
});
