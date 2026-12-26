import { describe, expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as state from '../../src/adapters/state/index.ts';
import { eventPath } from '../../src/adapters/state/index.ts';
import { NoTranscriptError } from '../../src/core/errors.ts';
import { defaultDeps } from '../../src/operations/deps.ts';
import { readTranscript, TURN_END_SETTLE_MS } from '../../src/operations/transcript.ts';
import { bench } from '../support/bench.ts';
import { recordedSession } from '../support/session.ts';

// The one read point behind read, actions, diff, -p and workflows: the file the
// worker's own hook named, or the provider's own export of its session.

const at = bench();
const claudeLine = (text: string): string =>
  `${JSON.stringify({
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'text', text }], stop_reason: 'end_turn' },
  })}\n`;

describe('readTranscript', () => {
  test('reads the file the hook named', async () => {
    const session = await recordedSession('w', at.env);
    const file = join(at.root, 'w.jsonl');
    await writeFile(file, claudeLine('hello'));
    await writeFile(eventPath('w', 'transcript-path', at.env), `${file}\n`);

    expect(await readTranscript(session, defaultDeps, at.env)).toMatchObject({
      content: claudeLine('hello'),
      ended: true,
    });
  });

  // A /clear or /new continues the worker in a new file, and the next hook names
  // it (umbel#141).
  test('follows the worker into the file a later hook named', async () => {
    const session = await recordedSession('w', at.env);
    for (const file of ['before', 'after']) {
      await writeFile(join(at.root, file), claudeLine(file));
      await writeFile(eventPath('w', 'transcript-path', at.env), join(at.root, file));
    }
    expect((await readTranscript(session, defaultDeps, at.env)).content).toBe(claudeLine('after'));
  });

  test('refuses at once when no hook has named one and nothing was sent', async () => {
    const session = await recordedSession('w', at.env);
    const started = Date.now();
    await expect(readTranscript(session, defaultDeps, at.env)).rejects.toBeInstanceOf(
      NoTranscriptError,
    );
    expect(Date.now() - started).toBeLessThan(TURN_END_SETTLE_MS);
  });

  // The CLI names its file at launch and writes it with the first prompt.
  test('waits for the file of a turn that has begun', async () => {
    const session = await recordedSession('w', at.env);
    const file = join(at.root, 'late.jsonl');
    await writeFile(eventPath('w', 'transcript-path', at.env), file);
    await writeFile(eventPath('w', 'sent', at.env), '');
    // It lands once the read has looked and found nothing.
    const readTextFile: typeof state.readTextFile = async (path) => {
      const text = await state.readTextFile(path);
      if (text === undefined) await writeFile(file, claudeLine('late'));
      return text;
    };
    const deps = { ...defaultDeps, fs: { ...state, readTextFile } };
    expect((await readTranscript(session, deps, at.env)).content).toBe(claudeLine('late'));
  });

  test('asks a provider that keeps no file to export the session its hook named', async () => {
    const session = await recordedSession('oc', at.env, { provider: 'opencode' });
    await writeFile(eventPath('oc', 'session-id', at.env), 'ses_test');
    const ran: string[][] = [];
    const exec = {
      run: async (argv: readonly string[]): Promise<string> => {
        ran.push([...argv]);
        return '{"messages":[]}';
      },
    };
    const { content } = await readTranscript(session, { ...defaultDeps, exec }, at.env);
    expect(content).toBe('{"messages":[]}');
    expect(ran).toEqual([['opencode', 'export', 'ses_test']]);
  });

  // opencode keeps every session in one database, and refuses an export while
  // another opencode is writing to it (umbel#172).
  test('asks again for an export the locked database refused, and only for that', async () => {
    const session = await recordedSession('oc', at.env, { provider: 'opencode' });
    await writeFile(eventPath('oc', 'session-id', at.env), 'ses_test');
    const failing = (message: string, times: number) => {
      let calls = 0;
      const run = async (): Promise<string> => {
        calls += 1;
        if (calls <= times) throw new Error(message);
        return '{"messages":[]}';
      };
      return { deps: { ...defaultDeps, exec: { run } }, calls: () => calls };
    };
    const locked = failing('exit 1: database is locked', 2);
    expect((await readTranscript(session, locked.deps, at.env)).content).toBe('{"messages":[]}');
    expect(locked.calls()).toBe(3);

    const broken = failing('exit 1: no such session', 1);
    await expect(readTranscript(session, broken.deps, at.env)).rejects.toThrow('no such session');
    expect(broken.calls()).toBe(1);
  });

  test('exports nothing before a hook has named the session', async () => {
    const session = await recordedSession('oc', at.env, { provider: 'opencode' });
    const exec = {
      run: async (): Promise<string> => {
        throw new Error('ran an export with no session id');
      },
    };
    await expect(readTranscript(session, { ...defaultDeps, exec }, at.env)).rejects.toBeInstanceOf(
      NoTranscriptError,
    );
  });
});
