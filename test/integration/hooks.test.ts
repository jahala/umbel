import { beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { execute } from '../../src/adapters/exec.ts';
import { ensureGlobalHooks } from '../../src/adapters/hooks/install.ts';
import { eventPath, eventsDir, sessionDir } from '../../src/adapters/state/index.ts';
import { claudeSettings } from '../../src/core/providers/claude-settings.ts';
import type { HookScripts } from '../../src/core/providers/types.ts';
import { bench } from '../support/bench.ts';
import { linesOf } from '../support/fakes.ts';
import { HOOKS, launchOptions } from '../support/launch.ts';
import { filesWithTheSecret, PLANTED_SECRET } from '../support/secret.ts';

describe('claudeSettings', () => {
  const settings = (...options: Parameters<typeof launchOptions>) =>
    JSON.parse(claudeSettings(launchOptions(...options)));

  test('contains Stop hook with command path', () => {
    const stopScriptPath = '/home/user/.umbel/hooks/stop.sh';
    const { hooks } = settings({ hooks: { ...HOOKS, stopScriptPath } });
    expect(JSON.stringify(hooks.Stop)).toContain(stopScriptPath);
  });

  test('hooks block has expected shape for Claude Code', () => {
    const { hooks } = settings();
    expect(Array.isArray(hooks.Stop)).toBe(true);
    expect(hooks.Stop.length).toBeGreaterThan(0);
  });

  test('with allowedTools includes permissions block', () => {
    const permissions = JSON.stringify(settings({ allowedTools: 'Read,Write,Bash' }).permissions);
    for (const tool of ['Read', 'Write', 'Bash']) expect(permissions).toContain(tool);
  });

  test('without allowedTools allows nothing by itself', () => {
    expect(settings().permissions).toEqual({ deny: ['AskUserQuestion'] });
  });

  test('with notifyScriptPath includes a Notification block for permission + idle prompts', () => {
    const notifyScriptPath = '/home/user/.umbel/hooks/notify.sh';
    const { hooks } = settings({ hooks: { ...HOOKS, notifyScriptPath } });
    const matchers = hooks.Notification.map((n: { matcher?: string }) => n.matcher);
    expect(matchers).toContain('permission_prompt');
    expect(matchers).toContain('idle_prompt');
    expect(JSON.stringify(hooks.Notification)).toContain(notifyScriptPath);
  });

  // Only the worker's own claude runs umbel's settings, so its SessionStart
  // may rebind: /clear starts a new session id in the same worker.
  test('registers SessionStart with the bind script', () => {
    const bindScriptPath = '/home/user/.umbel/hooks/bind.sh';
    const { hooks } = settings({ hooks: { ...HOOKS, bindScriptPath } });
    const commands = hooks.SessionStart.flatMap((group: { hooks: { command: string }[] }) =>
      group.hooks.map((hook) => hook.command),
    );
    expect(commands).toContain(`${bindScriptPath} rebind`);
  });
});

const at = bench();
const worker = 'worker';
let hooks: HookScripts;

beforeEach(async () => {
  hooks = await ensureGlobalHooks(at.env);
  await mkdir(eventsDir(worker, at.env), { recursive: true });
});

// Runs a hook as the worker's CLI does: with the payload on stdin.
async function fire(
  script: string,
  payload: object,
  args: string[] = [],
  PATH = process.env.PATH ?? '',
) {
  const { code } = await execute(['/bin/bash', script, ...args], {
    env: { PATH, UMBEL_STATE: at.state, UMBEL_SESSION_ID: worker },
    input: JSON.stringify(payload),
  });
  expect(code).toBe(0);
}

const event = (name: Parameters<typeof eventPath>[1]) => Bun.file(eventPath(worker, name, at.env));
const logged = (): Promise<string[]> => linesOf(eventPath(worker, 'log', at.env));
const permission = { notification_type: 'permission_prompt', message: 'Allow Bash(rm)?' };

describe('ensureGlobalHooks', () => {
  test.each([
    ['stop.sh', 'stopScriptPath'],
    ['notify.sh', 'notifyScriptPath'],
    ['bind.sh', 'bindScriptPath'],
  ] as const)('creates an executable %s', async (file, path) => {
    expect(hooks[path]).toEndWith(`hooks/${file}`);
    const script = await stat(hooks[path]);
    expect(script.isFile()).toBe(true);
    expect(script.mode & 0o111).toBeGreaterThan(0);
  });

  test('is idempotent — second call does not throw', async () => {
    expect(await ensureGlobalHooks(at.env)).toEqual(hooks);
  });
});

describe('stop.sh and notify.sh', () => {
  test('stop.sh marks the stop and logs it', async () => {
    await fire(hooks.stopScriptPath, {});
    expect(await event('stop').exists()).toBe(true);
    expect(await logged()).toEqual([expect.stringMatching(/^\d+ stop$/)]);
  });

  test('notify.sh writes the payload message to events/notification', async () => {
    await fire(hooks.notifyScriptPath, permission);
    expect(await event('notification').text()).toContain('Allow Bash(rm)?');
  });

  test('appends one JSON line per event (no clobber)', async () => {
    const kinds = ['permission_prompt', 'idle_prompt'];
    for (const kind of kinds) {
      await fire(hooks.notifyScriptPath, { ...permission, notification_type: kind });
    }
    const lines = await linesOf(eventPath(worker, 'notification', at.env));
    expect(lines.map((line) => JSON.parse(line).notification_type)).toEqual(kinds);
  });
});

// jahala/umbel#118: a nested CLI fires the worker's hooks too.
describe('bind.sh and identity', () => {
  const bind = (id: string, ...args: string[]) =>
    fire(hooks.bindScriptPath, { session_id: id, hook_event_name: 'SessionStart' }, args);
  const stop = (payload: object) =>
    fire(hooks.stopScriptPath, { hook_event_name: 'Stop', ...payload });

  test('bind.sh records the worker id once and never replaces it', async () => {
    await bind('ses_own');
    expect(await event('worker-session').text()).toBe('ses_own');
    await bind('ses_nested');
    expect(await event('worker-session').text()).toBe('ses_own');
  });

  test('bind.sh rebind replaces the id, for a CLI whose start event only the worker fires', async () => {
    await bind('ses_before_clear', 'rebind');
    await bind('ses_after_clear', 'rebind');
    expect(await event('worker-session').text()).toBe('ses_after_clear');
  });

  test('stop.sh ignores a stop from another session once bound', async () => {
    await bind('ses_own');
    await stop({ session_id: 'ses_nested', transcript_path: '/nested.jsonl' });
    expect(await event('stop').exists()).toBe(false);
    expect(await event('transcript-path').exists()).toBe(false);
    // Only the bind is logged; the ignored stop adds nothing.
    expect(await logged()).toEqual([expect.stringMatching(/^\d+ bind$/)]);
  });

  test('stop.sh fires for the bound session', async () => {
    await bind('ses_own');
    await stop({ session_id: 'ses_own', transcript_path: '/own.jsonl' });
    expect(await event('stop').exists()).toBe(true);
    expect((await event('transcript-path').text()).trim()).toBe('/own.jsonl');
  });

  test('events/log names each event, so `umbel logs` reads as a timeline', async () => {
    await bind('ses_own');
    await fire(hooks.notifyScriptPath, { ...permission, session_id: 'ses_own' });
    expect(await logged()).toEqual([
      expect.stringMatching(/^\d+ bind$/),
      expect.stringMatching(/^\d+ notify$/),
    ]);
  });

  test('a bind event that does not bind writes no log line', async () => {
    await bind('ses_own');
    await bind('ses_later');
    expect(await logged()).toEqual([expect.stringMatching(/^\d+ bind$/)]);
  });

  test('turn-start.sh appends "<timestamp> turn-start"', async () => {
    await fire(hooks.turnStartScriptPath, {});
    expect(await logged()).toEqual([expect.stringMatching(/^\d+ turn-start$/)]);
  });

  // A bound worker counts only its own id. A payload without one cannot be
  // shown to be its own, so it must leave the stop, path and log untouched.
  test('stop.sh refuses a stop that carries no id once bound (umbel#160)', async () => {
    await writeFile(eventPath(worker, 'worker-session', at.env), 'ses_own');
    await stop({ transcript_path: '/nested.jsonl' });
    expect(await event('stop').exists()).toBe(false);
    expect(await event('transcript-path').exists()).toBe(false);
    expect(await logged()).toEqual([]);
  });

  test('notify.sh refuses a notification that carries no id once bound (umbel#160)', async () => {
    await writeFile(eventPath(worker, 'worker-session', at.env), 'ses_own');
    await fire(hooks.notifyScriptPath, permission);
    expect(await event('notification').exists()).toBe(false);
  });

  test('with nothing bound, an event without an id still counts (today behaviour)', async () => {
    await stop({});
    expect(await event('stop').exists()).toBe(true);
  });

  // PATH holds the commands the scripts need and no jq, so `command -v jq` fails
  // as it does on a machine that never installed it. The binding was written by a
  // machine that had it.
  test('a machine without jq keeps the old behaviour: the bound stop still fires', async () => {
    const bin = join(at.root, 'bin-no-jq');
    await mkdir(bin);
    for (const cmd of ['mkdir', 'cat', 'touch', 'date']) {
      await symlink(Bun.which(cmd) ?? '', join(bin, cmd));
    }
    await writeFile(eventPath(worker, 'worker-session', at.env), 'ses_own');
    await fire(hooks.stopScriptPath, { hook_event_name: 'Stop' }, [], bin);
    expect(await event('stop').exists()).toBe(true);
  });

  test('notify.sh ignores another session notification once bound', async () => {
    await bind('ses_own');
    await fire(hooks.notifyScriptPath, { ...permission, session_id: 'ses_nested' });
    expect(await event('notification').exists()).toBe(false);
    await fire(hooks.notifyScriptPath, { ...permission, session_id: 'ses_own' });
    expect(await event('notification').text()).toContain('Allow Bash(rm)?');
  });
});

describe('the scripts between a worker and the disk', () => {
  // The scripts umbel puts between a worker and the disk (umbel#82), run as a CLI
  // runs them: in the worker's directory, with a payload on stdin.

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
});
