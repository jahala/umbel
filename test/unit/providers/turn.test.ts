import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AgyProvider } from '../../../src/core/providers/agy.ts';
import { ClaudeProvider } from '../../../src/core/providers/claude.ts';
import { CodexProvider } from '../../../src/core/providers/codex.ts';
import { OpenCodeProvider } from '../../../src/core/providers/opencode.ts';
import type { AgentProvider, TurnFailure } from '../../../src/core/providers/types.ts';

// Throws rather than defaulting, so a provider without the method fails every
// case instead of passing the ones that expect true.
function ended(provider: AgentProvider, lines: string[]): boolean {
  if (provider.turnEnded === undefined) throw new Error(`${provider.name} has no turnEnded`);
  return provider.turnEnded(lines.join('\n'));
}

// ---------------------------------------------------------------------------
// turnEnded: does the transcript already hold the end of the worker's turn?
//
// Shapes come from real transcripts. Claude writes one entry per content block
// and copies the whole message's stop_reason onto every one of them, so a
// thinking block of the final message already says end_turn. "A stop_reason is
// present" therefore proves nothing; only a text block that did not stop for a
// tool closes a turn. Codex brackets a turn with task_started and
// task_complete.
// ---------------------------------------------------------------------------

type Block = { type: string; text?: string };

function assistant(id: string, block: Block, stop: string | null): string {
  return JSON.stringify({
    type: 'assistant',
    message: { id, role: 'assistant', content: [block], stop_reason: stop },
  });
}

const prompt = JSON.stringify({ type: 'user', message: { role: 'user', content: 'go' } });
const toolResult = JSON.stringify({
  type: 'user',
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'ok' }] },
});
const metadata = JSON.stringify({ type: 'system', subtype: 'turn_duration' });

const claude = (...lines: string[]): boolean => ended(ClaudeProvider, lines);

describe('ClaudeProvider.turnEnded', () => {
  test('a final text block closes the turn', () => {
    expect(claude(prompt, assistant('m', { type: 'text', text: 'done' }, 'end_turn'))).toBe(true);
  });

  test('metadata written after the final text does not reopen it', () => {
    expect(
      claude(prompt, assistant('m', { type: 'text', text: 'done' }, 'end_turn'), metadata),
    ).toBe(true);
  });

  test('a stop_sequence ending closes the turn', () => {
    expect(claude(prompt, assistant('m', { type: 'text', text: 'done' }, 'stop_sequence'))).toBe(
      true,
    );
  });

  test('the final message with only its thinking block flushed is still open', () => {
    // The "nothing" symptom: the entry already carries end_turn, yet no text.
    expect(claude(prompt, toolResult, assistant('m2', { type: 'thinking' }, 'end_turn'))).toBe(
      false,
    );
  });

  test('the previous message last on disk is still open', () => {
    // The "previous message" symptom: text, then the tool use it ended with.
    expect(
      claude(
        prompt,
        assistant('m1', { type: 'text', text: 'Running the full check.' }, 'tool_use'),
        assistant('m1', { type: 'tool_use' }, 'tool_use'),
        toolResult,
      ),
    ).toBe(false);
  });

  test('text from a message that stopped for a tool is still open', () => {
    expect(claude(prompt, assistant('m1', { type: 'text', text: 'Running it.' }, 'tool_use'))).toBe(
      false,
    );
  });

  test("a new prompt after the last turn's closing text is an open turn", () => {
    // Observed on a real worker: a turn answered without a tool has no
    // assistant entry at all when its stop lands, so the newest closing text
    // on disk is the previous turn's.
    const closed = assistant('m1', { type: 'text', text: 'first answer' }, 'end_turn');
    expect(claude(prompt, closed, metadata, prompt)).toBe(false);
  });

  test('a prompt recorded as human opens a turn too', () => {
    const human = JSON.stringify({ type: 'human', message: { role: 'user', content: 'again' } });
    const closed = assistant('m1', { type: 'text', text: 'first answer' }, 'end_turn');
    expect(claude(prompt, closed, human)).toBe(false);
  });

  test('no assistant entry yet is still open', () => {
    expect(claude(prompt)).toBe(false);
  });

  test('an assistant entry it cannot read never holds a read', () => {
    const unreadable = JSON.stringify({
      type: 'assistant',
      message: { role: 'assistant', content: 42, stop_reason: 'end_turn' },
    });
    expect(claude(prompt, unreadable)).toBe(true);
  });

  test('is total over malformed lines', () => {
    expect(
      claude('not json', prompt, '{', assistant('m', { type: 'text', text: 'done' }, 'end_turn')),
    ).toBe(true);
  });
});

function event(type: string): string {
  return JSON.stringify({ type: 'event_msg', payload: { type } });
}

const codex = (...lines: string[]): boolean => ended(CodexProvider, lines);

describe('CodexProvider.turnEnded', () => {
  test('task_complete after task_started closes the turn', () => {
    expect(codex(event('task_started'), event('token_count'), event('task_complete'))).toBe(true);
  });

  test('a turn that has started and not completed is open', () => {
    expect(
      codex(
        event('task_started'),
        event('task_complete'),
        event('task_started'),
        event('token_count'),
      ),
    ).toBe(false);
  });

  test('an aborted turn has ended', () => {
    expect(codex(event('task_started'), event('turn_aborted'))).toBe(true);
  });

  test('a rollout without turn markers never holds a read', () => {
    // Older rollouts predate the markers. Unable to prove the turn open, the
    // read must not wait on it.
    expect(codex(event('agent_message'))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// opencode answers with an export: {info, messages: [{info, parts}]}. Its stop
// is session.status idle, which also fires when a turn ends with no final
// message at all (umbel#167). The export says whether there is a handback.
// ---------------------------------------------------------------------------

type OcMessage = { info: Record<string, unknown>; parts: unknown[] };

const ocExport = (...messages: OcMessage[]): string =>
  JSON.stringify({ info: { id: 'ses_x' }, messages });
const ocUser = (): OcMessage => ({ info: { role: 'user', time: { created: 1 } }, parts: [] });
const ocAnswer = (finish: unknown, parts: unknown[]): OcMessage => ({
  info: { role: 'assistant', finish, time: { created: 2, completed: 3 } },
  parts,
});
const ocText = (text: string): unknown => ({ type: 'text', text });
const ocTool = (status: string): unknown => ({ type: 'tool', tool: 'bash', state: { status } });

const opencode = (content: string): boolean => ended(OpenCodeProvider, [content]);

describe('OpenCodeProvider.turnEnded', () => {
  test('a completed reply with final text closes the turn', () => {
    expect(opencode(ocExport(ocUser(), ocAnswer('stop', [ocText('done')])))).toBe(true);
  });

  test('a turn that ended with no text is open: the empty handback of umbel#167', () => {
    expect(opencode(ocExport(ocUser(), ocAnswer('stop', [])))).toBe(false);
    expect(opencode(ocExport(ocUser(), ocAnswer('stop', [ocText('  \n')])))).toBe(false);
  });

  test('a message still calling tools is open', () => {
    expect(
      opencode(
        ocExport(ocUser(), ocAnswer('tool-calls', [ocTool('completed'), ocText('running')])),
      ),
    ).toBe(false);
  });

  test('a tool part still running keeps the turn open', () => {
    expect(
      opencode(ocExport(ocUser(), ocAnswer('stop', [ocTool('running'), ocText('done')]))),
    ).toBe(false);
  });

  test('a prompt with no reply yet is open', () => {
    expect(opencode(ocExport(ocUser(), ocAnswer('stop', [ocText('first')]), ocUser()))).toBe(false);
  });

  test('a message with no completed time is open', () => {
    const streaming = {
      info: { role: 'assistant', time: { created: 2 } },
      parts: [ocText('partial')],
    };
    expect(opencode(ocExport(ocUser(), streaming))).toBe(false);
  });

  test('an ending it does not name still closes the turn when text is on disk', () => {
    expect(opencode(ocExport(ocUser(), ocAnswer('unknown', [ocText('an answer')])))).toBe(true);
  });

  test('an empty export waits for the message it is owed', () => {
    expect(opencode(ocExport())).toBe(false);
  });

  test('an unreadable shape never holds a read', () => {
    expect(opencode('not json')).toBe(true);
    expect(opencode(JSON.stringify({ messages: 'nope' }))).toBe(true);
    expect(
      opencode(JSON.stringify({ messages: [{ info: { role: 'assistant' }, parts: 42 }] })),
    ).toBe(true);
    expect(opencode(JSON.stringify({ messages: [42] }))).toBe(true);
  });
});

describe('a turn the provider refused', () => {
  // ---------------------------------------------------------------------------
  // turnFailure: did the provider refuse the worker's newest turn, and why?
  //
  // The codex rollouts were recorded from 0.154.0 on 2026-12-24: one account at its
  // usage limit, one model the account cannot use. codex ends such a turn with a
  // task_complete that carries an `error`, and fires no Stop hook.
  // ---------------------------------------------------------------------------

  const fixture = (path: string): string =>
    readFileSync(join(import.meta.dir, '../../fixtures', path), 'utf8');

  function failure(provider: AgentProvider, content: string): TurnFailure | undefined {
    if (provider.turnFailure === undefined) throw new Error(`${provider.name} has no turnFailure`);
    return provider.turnFailure(content);
  }

  const LIMIT = fixture('error/codex-0.154-limit-rollout.jsonl');
  const MODEL = fixture('error/codex-0.154-model-rollout.jsonl');
  const event = (payload: object): string =>
    `${JSON.stringify({ timestamp: '2026-12-24T21:00:00.000Z', type: 'event_msg', payload })}\n`;
  const STARTED = event({ type: 'task_started' });
  const ANSWERED = event({ type: 'task_complete', last_agent_message: 'done' });

  describe('CodexProvider.turnFailure', () => {
    test("a usage limit is codex's own line, reset time included, at the time it was written", () => {
      expect(failure(CodexProvider, LIMIT)).toEqual({
        message:
          "You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit " +
          'https://chatgpt.com/codex/settings/usage to purchase more credits or try again at ' +
          'Dec 25th, 2026 12:37 AM.',
        at: Date.parse('2026-12-24T20:51:39.630Z'),
      });
    });

    test("an API error's JSON is reduced to the sentence inside it", () => {
      expect(failure(CodexProvider, MODEL)?.message).toBe(
        "The 'no-such-model-x' model is not supported when using Codex with a ChatGPT account.",
      );
    });

    test('a turn that answered did not fail', () => {
      expect(failure(CodexProvider, STARTED + ANSWERED)).toBeUndefined();
    });

    test('a failure is history once another turn has started, answered or not', () => {
      expect(failure(CodexProvider, LIMIT + STARTED)).toBeUndefined();
      expect(failure(CodexProvider, LIMIT + STARTED + ANSWERED)).toBeUndefined();
    });

    test("an error without a message names codex's code for it", () => {
      const bare = STARTED + event({ type: 'task_complete', error: { codex_error_info: 'other' } });
      expect(failure(CodexProvider, bare)?.message).toBe(
        'codex ended the turn with an error: other',
      );
    });

    test('is total over an empty and a foreign transcript', () => {
      expect(failure(CodexProvider, '')).toBeUndefined();
      expect(failure(CodexProvider, 'not json\n{"type":"event_msg"}\n')).toBeUndefined();
    });
  });

  describe('CodexProvider.parseTranscript, after a turn that failed', () => {
    test("an earlier answer is not handed back as the failed turn's own", () => {
      const answered = STARTED + ANSWERED;
      expect(CodexProvider.parseTranscript(answered)).toBe('done');
      expect(CodexProvider.parseTranscript(answered + LIMIT)).toBe('');
    });
  });

  describe('AgyProvider.turnFailure', () => {
    test('a result with status ERROR is a failed turn', () => {
      expect(failure(AgyProvider, fixture('agy/1.2.10-error.jsonl'))).toEqual({
        message: 'stream input message is missing the "event" field',
      });
    });

    test('a turn that answered did not fail', () => {
      expect(failure(AgyProvider, fixture('agy/1.2.10-two-turns.jsonl'))).toBeUndefined();
    });
  });

  describe('OpenCodeProvider.turnFailure', () => {
    // Recorded from 1.18.18 against an endpoint that answered 402.
    const REFUSED = fixture('opencode/1.18.18-refused-export.json');

    test('a reply that holds an error is a failed turn, and the turn is over', () => {
      expect(failure(OpenCodeProvider, REFUSED)).toEqual({ message: 'Insufficient balance' });
      expect(OpenCodeProvider.turnEnded?.(REFUSED)).toBe(true);
    });

    test('a person who interrupts the turn is no failure of the provider', () => {
      const aborted = REFUSED.replace('"APIError"', '"MessageAbortedError"');
      expect(failure(OpenCodeProvider, aborted)).toBeUndefined();
    });

    test('a turn that answered did not fail, nor did one that cannot be read', () => {
      expect(
        failure(OpenCodeProvider, fixture('opencode/1.18.18-tool-export.json')),
      ).toBeUndefined();
      expect(failure(OpenCodeProvider, 'not json')).toBeUndefined();
    });
  });
});
