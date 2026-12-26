import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { eventPath } from '../../src/adapters/state/index.ts';
import { actions, formatManifest } from '../../src/operations/views/actions.ts';
import { bench } from '../support/bench.ts';
import { turn, umbel } from '../support/cli.ts';
import { spawnWorker } from '../support/fakes.ts';
import { hookedTranscript, recordedSession } from '../support/session.ts';

const at = bench();

// A session whose hook has named a transcript with these entries, one to a line.
async function sessionWith(entries: object[], provider: 'claude' | 'codex' = 'claude') {
  await recordedSession('worker', at.env, { provider });
  await hookedTranscript(
    'worker',
    at.env,
    entries.map((entry) => JSON.stringify(entry)).join('\n'),
  );
}
// ---------------------------------------------------------------------------
// actions operation — end-to-end through meta + jsonl
// ---------------------------------------------------------------------------

describe('actions operation', () => {
  test('returns "(no transcript yet)" when no hook has named one', async () => {
    await recordedSession('worker', at.env);
    const out = await actions({ name: 'worker', env: at.env });
    expect(out).toBe('(no transcript yet)');
  });

  test('Codex provider with empty transcript → empty manifest, no crash', async () => {
    // All three shipped providers (Claude, Codex, Gemini) implement
    // extractActions. This test exercises Codex's implementation through the
    // operations layer with empty content — verifies the integration path
    // works for non-Claude providers.
    await sessionWith([], 'codex');
    const out = await actions({ name: 'worker', env: at.env });
    expect(out).toContain('## Worker actions (0 turns)');
    expect(out).toContain('(no final message yet)');
  });

  test('Claude session with tool_use blocks → formatted manifest', async () => {
    const turns = [
      {
        type: 'user',
        message: { role: 'user', content: [{ type: 'text', text: 'review and fix' }] },
      },
      {
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              name: 'Read',
              input: { file_path: '/repo/foo.ts' },
              tool_use_id: 'tu1',
            },
            {
              type: 'tool_use',
              name: 'Edit',
              input: { file_path: '/repo/foo.ts', old_string: 'a', new_string: 'b' },
              tool_use_id: 'tu2',
            },
            {
              type: 'tool_use',
              name: 'Bash',
              input: { command: 'bun test' },
              tool_use_id: 'tu3',
            },
          ],
          stop_reason: 'tool_use',
        },
      },
      {
        type: 'user',
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'tu1', content: 'file contents' },
            { type: 'tool_result', tool_use_id: 'tu2', content: 'edit ok' },
            { type: 'tool_result', tool_use_id: 'tu3', content: 'tests pass' },
          ],
        },
      },
      {
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'All tests pass after the fix.' }],
          stop_reason: 'end_turn',
        },
      },
    ];

    await sessionWith(turns);
    const out = await actions({ name: 'worker', env: at.env });

    // Header + structural sections present
    expect(out).toContain('## Worker actions (1 turn)');
    expect(out).toContain('Tools: Read×1, Edit×1, Bash×1');
    expect(out).toContain('Files read: /repo/foo.ts');
    expect(out).toContain('Files edited: /repo/foo.ts');
    expect(out).toContain('Bash:');
    expect(out).toContain('bun test');
    expect(out).toContain('## Final message');
    expect(out).toContain('All tests pass after the fix.');
    // No errors section when no errors
    expect(out).not.toContain('## Errors');
  });

  test('Claude session with errors → manifest includes errors section', async () => {
    const turns = [
      {
        type: 'user',
        message: { role: 'user', content: [{ type: 'text', text: 'try' }] },
      },
      {
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              name: 'Edit',
              input: { file_path: '/missing.ts', old_string: 'x', new_string: 'y' },
              tool_use_id: 'tu_err',
            },
          ],
          stop_reason: 'tool_use',
        },
      },
      {
        type: 'user',
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'tu_err',
              content: 'File not found: /missing.ts',
              is_error: true,
            },
          ],
        },
      },
      {
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Failed.' }],
          stop_reason: 'end_turn',
        },
      },
    ];

    await sessionWith(turns);
    const out = await actions({ name: 'worker', env: at.env });

    expect(out).toContain('## Errors (1)');
    expect(out).toContain('File not found: /missing.ts');
  });

  test('text-only session (no tool_use) → empty Tools omitted, final message present', async () => {
    const turns = [
      {
        type: 'user',
        message: { role: 'user', content: [{ type: 'text', text: 'hi' }] },
      },
      {
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Hello!' }],
          stop_reason: 'end_turn',
        },
      },
    ];

    await sessionWith(turns);
    const out = await actions({ name: 'worker', env: at.env });

    expect(out).toContain('## Worker actions (1 turn)');
    expect(out).not.toContain('Tools:');
    expect(out).not.toContain('Files');
    expect(out).not.toContain('Bash:');
    expect(out).toContain('Hello!');
  });
});

// umbel#68: a codex worker in its first turn has fired no stop. Its start event
// has named its rollout, in a home that every codex worker writes to.
describe('actions operation: a codex worker with no stop yet', () => {
  test('reads its own rollout while another worker in the same cwd has a newer one', async () => {
    const { env, cwd } = at;
    const name = 'mid-turn';
    await recordedSession(name, env, { provider: 'codex', cwd });
    const rolloutDir = join(at.state, 'codex-home', 'sessions', '2026', '10', '22');
    await mkdir(rolloutDir, { recursive: true });
    const rollout = [
      JSON.stringify({
        timestamp: '2026-10-22T10:00:00.000Z',
        type: 'session_meta',
        payload: { id: 'r1', cwd, originator: 'codex-tui', cli_version: '0.154.0' },
      }),
      JSON.stringify({
        timestamp: '2026-10-22T10:00:01.000Z',
        type: 'event_msg',
        payload: { type: 'task_started', turn_id: 't1' },
      }),
      JSON.stringify({
        timestamp: '2026-10-22T10:00:02.000Z',
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          turn_id: 't1',
          item: {
            type: 'CommandExecution',
            command: ['/bin/zsh', '-lc', 'bun test'],
            status: 'completed',
            exit_code: 0,
            stdout: 'ok\n',
            stderr: '',
          },
        },
      }),
      JSON.stringify({
        timestamp: '2026-10-22T10:00:03.000Z',
        type: 'event_msg',
        payload: { type: 'task_complete', turn_id: 't1', last_agent_message: 'tests pass' },
      }),
    ].join('\n');
    const mine = join(rolloutDir, 'rollout-2026-10-22T10-00-00-r1.jsonl');
    await writeFile(mine, rollout, 'utf8');
    await writeFile(eventPath(name, 'transcript-path', env), mine, 'utf8');
    const otherWorker = [
      JSON.stringify({
        timestamp: '2026-10-22T10:00:04.000Z',
        type: 'session_meta',
        payload: { id: 'r2', cwd, originator: 'codex-tui', cli_version: '0.154.0' },
      }),
      JSON.stringify({
        timestamp: '2026-10-22T10:00:05.000Z',
        type: 'event_msg',
        payload: { type: 'task_complete', turn_id: 't9', last_agent_message: 'other worker' },
      }),
    ].join('\n');
    await writeFile(join(rolloutDir, 'rollout-2026-10-22T10-00-04-r2.jsonl'), otherWorker, 'utf8');

    const out = await actions({ name, env });

    expect(out).toContain('## Worker actions (1 turn)');
    expect(out).toContain('exec_command×1');
    expect(out).toContain('bun test');
    expect(out).toContain('tests pass');
    expect(out).not.toContain('other worker');
  });
});

// ---------------------------------------------------------------------------
// formatManifest — pure formatter tests
// ---------------------------------------------------------------------------

describe('formatManifest', () => {
  test('handles plural vs singular turn label', () => {
    const base = {
      toolsUsed: {},
      filesRead: [],
      filesEdited: [],
      filesWritten: [],
      bashCommands: [],
      errors: [],
      finalMessage: '',
    };
    expect(formatManifest({ ...base, turnCount: 0 })).toContain('(0 turns)');
    expect(formatManifest({ ...base, turnCount: 1 })).toContain('(1 turn)');
    expect(formatManifest({ ...base, turnCount: 5 })).toContain('(5 turns)');
  });

  test('truncates very long bash commands and replaces newlines', () => {
    const longCmd = 'a'.repeat(500);
    const out = formatManifest({
      toolsUsed: { Bash: 1 },
      filesRead: [],
      filesEdited: [],
      filesWritten: [],
      bashCommands: [longCmd],
      errors: [],
      finalMessage: 'done',
      turnCount: 1,
    });
    expect(out).toContain('a'.repeat(200));
    expect(out).toContain('…');
  });

  test('multiline error becomes one-line with ⏎ marker', () => {
    const out = formatManifest({
      toolsUsed: { Bash: 1 },
      filesRead: [],
      filesEdited: [],
      filesWritten: [],
      bashCommands: ['ls'],
      errors: ['line 1\nline 2\nline 3'],
      finalMessage: 'ok',
      turnCount: 1,
    });
    expect(out).toContain('line 1 ⏎ line 2 ⏎ line 3');
  });

  test('empty finalMessage shows placeholder', () => {
    const out = formatManifest({
      toolsUsed: {},
      filesRead: [],
      filesEdited: [],
      filesWritten: [],
      bashCommands: [],
      errors: [],
      finalMessage: '',
      turnCount: 0,
    });
    expect(out).toContain('(no final message yet)');
  });
});

/**
 * `umbel actions --json` — machine-readable ActionManifest egress.
 *
 * The text digest is for LLM orchestrators; --json is for code callers (the
 * pleach conductor assembles WorkerResult.filesTouched from it). Drives the
 * real CLI as a subprocess with the fake-claude fixture.
 */
describe('actions --json', () => {
  test('emits the ActionManifest as a single JSON object on stdout', async () => {
    const { name, env } = await spawnWorker(at);
    expect((await turn(name, 'manifest please', env)).code).toBe(0);

    const r = await umbel(['actions', '--json', name], env);
    expect(r.code).toBe(0);
    const manifest = JSON.parse(r.stdout);
    expect(manifest).toEqual({
      toolsUsed: expect.any(Object),
      filesRead: [],
      filesEdited: [],
      filesWritten: [],
      bashCommands: [],
      errors: [],
      finalMessage: expect.stringContaining('manifest please'),
      turnCount: 1,
    });
    // stdout is ONLY the JSON object
    expect(r.stdout.trim()).toBe(JSON.stringify(manifest));
  });

  test('missing session exits non-zero (no JSON error envelope)', async () => {
    const r = await umbel(['actions', '--json', 'nobody'], at.env);
    expect(r.code).not.toBe(0);
    expect(r.stdout.trim()).toBe('');
  });
});
