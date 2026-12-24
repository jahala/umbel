import { afterEach, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as fsState from '../../src/adapters/fs-state.ts';
import * as tmux from '../../src/adapters/tmux.ts';
import { SessionSchema } from '../../src/core/types.ts';
import { send } from '../../src/operations/send.ts';

// A short turn can end before send has finished confirming that it began. The
// `sent` mark says when the prompt was typed; stamped with the moment send got
// round to writing it, it was newer than the stop and the worker read busy for
// good. Found by the host contract test on a loaded machine.

let root = '';
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

test('a turn that ends before send returns still reads as ended', async () => {
  root = await mkdtemp(join(tmpdir(), 'umbel-turn-marks-'));
  const env = { UMBEL_STATE: root };
  const events = fsState.eventsDir('quick', env);
  await mkdir(events, { recursive: true });
  await fsState.writeMeta(
    'quick',
    SessionSchema.parse({
      name: 'quick',
      cwd: root,
      anonymous: false,
      createdAt: Date.now(),
      turnStartEvent: 'turn-start',
    }),
    env,
  );

  await send({
    name: 'quick',
    prompt: 'one word, please',
    env,
    deps: {
      tmux: {
        ...tmux,
        paneState: async () => ({ exists: true, dead: false }),
        capturePane: async () => '',
        // The whole turn happens while the text is being typed.
        sendText: async () => {
          await writeFile(join(events, 'turn-start'), '');
          await writeFile(join(events, 'stop'), '');
          await writeFile(join(events, 'log'), '1 turn-start\n2 stop\n', { flag: 'a' });
        },
      },
    },
  });

  const mtime = async (event: string) => (await stat(join(events, event))).mtimeMs;
  expect(await mtime('sent')).toBeLessThanOrEqual(await mtime('stop'));
  const log = await readFile(join(events, 'log'), 'utf8');
  expect(log.split('\n').map((l) => l.split(' ')[1])).toEqual([
    'sent',
    'turn-start',
    'stop',
    undefined as never,
  ]);
});
