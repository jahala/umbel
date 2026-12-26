import { afterEach, expect, setSystemTime, test } from 'bun:test';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { eventPath } from '../../src/adapters/state/index.ts';
import * as tmux from '../../src/adapters/tmux.ts';
import { send } from '../../src/operations/send/send.ts';
import { bench } from '../support/bench.ts';
import { recordedSession } from '../support/session.ts';

const at = bench();
const name = 'quick';
const event = (kind: string): string => eventPath(name, kind as never, at.env);

afterEach(() => {
  setSystemTime();
});

// A short turn can end before send has finished confirming that it began. The
// `sent` mark says when the prompt was typed; stamped with the moment send got
// round to writing it, it was newer than the stop and the worker read busy for
// good. Found by the host contract test on a loaded machine.
//
// Linux stamps files from a clock that runs up to a few milliseconds behind the
// one a process reads, so the two marks must not come from both.
test.each([
  ['', 0],
  [' though the process clock runs ahead of the file system', 60_000],
])('a turn that ends before send returns still reads as ended%s', async (_, aheadMs) => {
  setSystemTime(new Date(Date.now() + aheadMs));
  await recordedSession(name, at.env, { turnStartEvent: 'turn-start' });

  await send({
    name,
    prompt: 'one word, please',
    env: at.env,
    deps: {
      tmux: {
        ...tmux,
        paneState: async () => ({ exists: true, dead: false }),
        capturePane: async () => '',
        // The whole turn happens while the text is being typed.
        sendText: async () => {
          await writeFile(event('turn-start'), '');
          await writeFile(event('stop'), '');
          await writeFile(event('log'), '1 turn-start\n2 stop\n', { flag: 'a' });
        },
      },
    },
  });

  const mtime = async (kind: string) => (await stat(event(kind))).mtimeMs;
  expect(await mtime('sent')).toBeLessThanOrEqual(await mtime('stop'));
  const log = (await readFile(event('log'), 'utf8')).trimEnd().split('\n');
  expect(log.map((line) => line.split(' ')[1])).toEqual(['sent', 'turn-start', 'stop']);
});
