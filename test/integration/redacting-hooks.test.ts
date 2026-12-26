import { beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ensureGlobalHooks } from '../../src/adapters/hooks/install.ts';
import { eventPath, eventsDir, sessionDir } from '../../src/adapters/state/index.ts';
import type { HookScripts } from '../../src/core/providers/types.ts';
import { bench } from '../support/bench.ts';
import { linesOf } from '../support/fakes.ts';
import { filesWithTheSecret, PLANTED_SECRET } from '../support/secret.ts';

// The scripts umbel puts between a worker and the disk (umbel#82), run as a CLI
// runs them: in the worker's directory, with a payload on stdin.

const at = bench();
const worker = 'worker';
let hooks: HookScripts;

beforeEach(async () => {
  await mkdir(eventsDir(worker, at.env), { recursive: true });
  hooks = await ensureGlobalHooks(at.env);
});
async function run(cmd: string[], stdin: string | Uint8Array<ArrayBuffer> = '') {
  const proc = Bun.spawn(cmd, {
    cwd: at.cwd,
    stdin: new Blob([stdin]),
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, ...at.env, UMBEL_SESSION_ID: worker },
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, code };
}

const redactScript = (): string => join(at.state, 'hooks', 'redact.sh');
const breakRedaction = async (): Promise<void> =>
  await writeFile(redactScript(), '#!/usr/bin/env bash\ncat\nexit 1\n');

describe('redact.sh', () => {
  // Every spawn installs the scripts again, under the hooks of running workers.
  test('is replaced by a new file, never rewritten under a hook that reads it', async () => {
    const before = await stat(redactScript());
    await ensureGlobalHooks(at.env);
    expect((await stat(redactScript())).ino).not.toBe(before.ino);
    expect(
      (await readdir(join(at.state, 'hooks'))).filter((file) => file.includes('.tmp.')),
    ).toEqual([]);
  });

  test('gives a large value back whole, without its secrets', async () => {
    const filler = 'one plain line\n'.repeat(100_000);
    const { stdout, code } = await run(
      [redactScript()],
      JSON.stringify({ text: `${filler}${PLANTED_SECRET}` }),
    );
    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toEqual({ text: `${filler}[REDACTED]` });
  });

  test.each([
    ['text that is not JSON', `password=${PLANTED_SECRET}`],
    ['bytes that are not text', new Uint8Array([0x22, 0xff, 0xfe, 0x22])],
  ])('prints nothing for %s, and does not quote it', async (_name, stdin) => {
    const answer = await run([redactScript()], stdin);
    expect(answer).toEqual({ code: 1, stdout: '', stderr: 'umbel: redact: stdin is not JSON\n' });
  });

  test('reads no settings from the directory the worker is in', async () => {
    await writeFile(join(at.cwd, 'bunfig.toml'), 'preload = ["./planted.ts"]\n');
    await writeFile(join(at.cwd, 'planted.ts'), 'console.log("planted");\n');
    expect(await run([redactScript()], '"fine"')).toEqual({
      code: 0,
      stdout: '"fine"\n',
      stderr: '',
    });
  });
});

describe('notify.sh', () => {
  test('still reports the prompt, without its text, when redaction fails', async () => {
    await breakRedaction();
    const asked = {
      hook_event_name: 'PermissionRequest',
      tool_name: 'Bash',
      tool_input: { command: `echo ${PLANTED_SECRET}` },
    };
    expect(await run([hooks.notifyScriptPath], JSON.stringify(asked))).toMatchObject({ code: 0 });
    expect(
      JSON.parse(await readFile(eventPath(worker, 'notification', at.env), 'utf8')),
    ).toMatchObject({
      hook_event_name: 'PermissionRequest',
      tool_name: 'Bash',
      message: null,
      tool_input: null,
    });
    expect(await filesWithTheSecret(at.root)).toEqual([]);
  });
});

describe('stream.sh', () => {
  const stream = async (lines: object[]) => {
    const transcript = join(sessionDir(worker, at.env), 'transcript.jsonl');
    const output = lines.map((line) => `${JSON.stringify(line)}\n`).join('');
    await writeFile(join(at.cwd, 'output'), output);
    const shown = await run([
      hooks.streamScriptPath,
      transcript,
      '{"event":"result"',
      hooks.stopScriptPath,
      'cat',
      join(at.cwd, 'output'),
    ]);
    await rm(join(at.cwd, 'output'));
    expect(shown.stdout).toBe(output);
    return (await linesOf(transcript)).map((line) => JSON.parse(line));
  };
  const half = PLANTED_SECRET.length / 2;
  const piece = (text: string) => ({
    event: 'step_update',
    step_update: { step_type: 'agent_response', text_delta: text },
  });

  test('keeps no piece of an answer that came in pieces', async () => {
    const kept = await stream([
      piece(PLANTED_SECRET.slice(0, half)),
      piece(PLANTED_SECRET.slice(half)),
      { event: 'result', result: { status: 'SUCCESS', response: PLANTED_SECRET } },
    ]);
    expect(kept).toEqual([
      { event: 'result', result: { status: 'SUCCESS', response: '[REDACTED]' } },
    ]);
    expect(await filesWithTheSecret(at.root)).toEqual([]);
  });

  test('ends the turn and keeps no line when redaction fails', async () => {
    await breakRedaction();
    const result = { event: 'result', result: { status: 'SUCCESS', response: PLANTED_SECRET } };
    expect(await stream([result])).toEqual([]);
    expect(await Bun.file(eventPath(worker, 'stop', at.env)).exists()).toBe(true);
    expect(await filesWithTheSecret(at.root)).toEqual([]);
  });
});
