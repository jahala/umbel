import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { OpenCodeProvider } from '../../../src/core/providers/opencode.ts';

// ---------------------------------------------------------------------------
// Sample opencode export JSON (as produced by `opencode export <sessionId>`)
// ---------------------------------------------------------------------------

function makeExportJson(messages: Array<{ role: string; textParts: string[] }>): string {
  return JSON.stringify({
    info: {
      id: 'ses_abc123',
      slug: 'test-session',
      projectID: 'global',
      directory: '/tmp/test',
      title: 'Test session',
      model: { id: 'big-pickle', providerID: 'opencode', variant: 'default' },
      version: '1.15.12',
    },
    messages: messages.map((m) => ({
      info: { role: m.role },
      parts: m.textParts.map((t) => ({ type: 'text', text: t })),
    })),
  });
}

// ---------------------------------------------------------------------------
// OpenCodeProvider.parseTranscript
// ---------------------------------------------------------------------------

describe('OpenCodeProvider.parseTranscript', () => {
  test('returns text from last assistant message — single turn', () => {
    const content = makeExportJson([
      { role: 'user', textParts: ['say hello'] },
      { role: 'assistant', textParts: ['OPENCODE_OK'] },
    ]);
    expect(OpenCodeProvider.parseTranscript(content)).toBe('OPENCODE_OK');
  });

  test('returns text from the LAST assistant message when multiple exist', () => {
    const content = makeExportJson([
      { role: 'user', textParts: ['first'] },
      { role: 'assistant', textParts: ['first answer'] },
      { role: 'user', textParts: ['second'] },
      { role: 'assistant', textParts: ['OPENCODE_OK'] },
    ]);
    const result = OpenCodeProvider.parseTranscript(content);
    expect(result).toBe('OPENCODE_OK');
    expect(result).not.toContain('first answer');
  });

  test('concatenates multiple text parts of the last assistant message', () => {
    const content = makeExportJson([
      { role: 'user', textParts: ['hi'] },
      { role: 'assistant', textParts: ['part one ', 'part two'] },
    ]);
    expect(OpenCodeProvider.parseTranscript(content)).toBe('part one part two');
  });

  test('ignores non-text parts in last assistant message', () => {
    const exportObj = {
      info: {
        id: 'ses_x',
        slug: 'x',
        projectID: 'global',
        directory: '/tmp',
        title: 'x',
        model: { id: 'big-pickle', providerID: 'opencode', variant: 'default' },
        version: '1.15.12',
      },
      messages: [
        {
          info: { role: 'user' },
          parts: [{ type: 'text', text: 'hello' }],
        },
        {
          info: { role: 'assistant' },
          parts: [
            { type: 'step-start' },
            { type: 'reasoning', text: 'thinking...' },
            { type: 'text', text: 'OPENCODE_OK' },
            { type: 'step-finish', reason: 'stop' },
          ],
        },
      ],
    };
    expect(OpenCodeProvider.parseTranscript(JSON.stringify(exportObj))).toBe('OPENCODE_OK');
  });

  test('skips trailing non-assistant messages to find last assistant (system metadata)', () => {
    // Mirrors real opencode: export may append metadata entries after the assistant message
    const exportObj = {
      info: {
        id: 'ses_x',
        slug: 'x',
        projectID: 'global',
        directory: '/tmp',
        title: 'x',
        model: { id: 'big-pickle', providerID: 'opencode', variant: 'default' },
        version: '1.15.12',
      },
      messages: [
        { info: { role: 'user' }, parts: [{ type: 'text', text: 'hi' }] },
        { info: { role: 'assistant' }, parts: [{ type: 'text', text: 'OPENCODE_OK' }] },
        { info: { role: 'system' }, parts: [{ type: 'text', text: 'some metadata' }] },
      ],
    };
    expect(OpenCodeProvider.parseTranscript(JSON.stringify(exportObj))).toBe('OPENCODE_OK');
  });

  test('returns empty string for empty string input (no throw)', () => {
    expect(OpenCodeProvider.parseTranscript('')).toBe('');
  });

  test('returns empty string for whitespace-only input (no throw)', () => {
    expect(OpenCodeProvider.parseTranscript('   \n  ')).toBe('');
  });

  test('returns empty string for malformed JSON (no throw)', () => {
    expect(OpenCodeProvider.parseTranscript('not valid json')).toBe('');
  });

  test('returns empty string when messages array is empty', () => {
    const content = makeExportJson([]);
    expect(OpenCodeProvider.parseTranscript(content)).toBe('');
  });

  test('returns empty string when no assistant messages exist', () => {
    const content = makeExportJson([{ role: 'user', textParts: ['hi'] }]);
    expect(OpenCodeProvider.parseTranscript(content)).toBe('');
  });

  test('returns empty string when assistant message has no text parts', () => {
    const exportObj = {
      info: {
        id: 'ses_x',
        slug: 'x',
        projectID: 'global',
        directory: '/tmp',
        title: 'x',
        model: { id: 'big-pickle', providerID: 'opencode', variant: 'default' },
        version: '1.15.12',
      },
      messages: [
        { info: { role: 'user' }, parts: [{ type: 'text', text: 'hi' }] },
        {
          info: { role: 'assistant' },
          parts: [{ type: 'step-start' }, { type: 'step-finish', reason: 'stop' }],
        },
      ],
    };
    expect(OpenCodeProvider.parseTranscript(JSON.stringify(exportObj))).toBe('');
  });
});

// ---------------------------------------------------------------------------
// A turn whose newest assistant message carries no text
//
// opencode writes one assistant message per step. A step that only calls a
// tool holds step-start/tool/step-finish and no text, so the answer to read
// may be the newest text in the turn rather than the newest message
// (test/fixtures/opencode/1.18.18-mid-step-export.json, real 1.18.18 export).
// ---------------------------------------------------------------------------

function recorded(name: string): string {
  return readFileSync(join(import.meta.dir, '../../fixtures/opencode', name), 'utf8');
}

function turnExport(messages: Array<{ role: string; parts: Array<Record<string, unknown>> }>) {
  return JSON.stringify({
    info: { id: 'ses_x' },
    messages: messages.map((m) => ({ info: { role: m.role }, parts: m.parts })),
  });
}

describe('OpenCodeProvider.parseTranscript — newest message carries no text', () => {
  test('returns the turn text when the newest assistant message is a tool step', () => {
    const text = OpenCodeProvider.parseTranscript(recorded('1.18.18-mid-step-export.json'));
    expect(text).toContain('Rivers are the arteries');
  });

  test('does not return the previous turn when the open turn has no text yet', () => {
    const content = turnExport([
      { role: 'user', parts: [{ type: 'text', text: 'first question' }] },
      { role: 'assistant', parts: [{ type: 'text', text: 'first answer' }] },
      { role: 'user', parts: [{ type: 'text', text: 'second question' }] },
      { role: 'assistant', parts: [{ type: 'step-start' }, { type: 'tool', tool: 'bash' }] },
    ]);
    expect(OpenCodeProvider.parseTranscript(content)).toBe('');
  });

  test('skips an empty newest message and returns the turn text', () => {
    const content = turnExport([
      { role: 'user', parts: [{ type: 'text', text: 'question' }] },
      { role: 'assistant', parts: [{ type: 'text', text: 'the answer' }] },
      { role: 'assistant', parts: [] },
    ]);
    expect(OpenCodeProvider.parseTranscript(content)).toBe('the answer');
  });
});

// ---------------------------------------------------------------------------
// OpenCodeProvider.exportTranscript
// ---------------------------------------------------------------------------

describe('OpenCodeProvider.exportTranscript', () => {
  test('returns ["opencode", "export", sessionId]', () => {
    expect(OpenCodeProvider.exportTranscript?.('ses_x')).toEqual(['opencode', 'export', 'ses_x']);
  });

  test('uses the provided sessionId verbatim', () => {
    const id = 'ses_18bd6934fffeUtJ410PvuGHVbo';
    const result = OpenCodeProvider.exportTranscript?.(id);
    expect(result).toEqual(['opencode', 'export', id]);
  });
});

// ---------------------------------------------------------------------------
// OpenCodeProvider.buildLaunch
// ---------------------------------------------------------------------------

describe('OpenCodeProvider.buildLaunch', () => {
  const baseOpts = {
    sessionId: 'test-session',
    cwd: '/tmp/proj',
    hookScriptPath: '/home/user/.umbel/hooks/opencode-stop.ts',
  };

  test('bin is "opencode"', () => {
    const spec = OpenCodeProvider.buildLaunch(baseOpts);
    expect(spec.bin).toBe('opencode');
  });

  test('files is empty array (opencode uses global plugin config, not cwd files)', () => {
    const spec = OpenCodeProvider.buildLaunch(baseOpts);
    expect(spec.files).toEqual([]);
  });

  test('disables the autoupdate check that opens a modal over the input box', () => {
    const spec = OpenCodeProvider.buildLaunch(baseOpts);
    expect(spec.env).toEqual({ OPENCODE_DISABLE_AUTOUPDATE: '1' });
  });

  test('without model, args is empty', () => {
    const spec = OpenCodeProvider.buildLaunch(baseOpts);
    expect(spec.args).toEqual([]);
  });

  test('with model, args is ["-m", model]', () => {
    const spec = OpenCodeProvider.buildLaunch({
      ...baseOpts,
      model: 'anthropic/claude-sonnet-4-5',
    });
    expect(spec.args).toEqual(['-m', 'anthropic/claude-sonnet-4-5']);
  });

  test('free model passes through unchanged', () => {
    const spec = OpenCodeProvider.buildLaunch({ ...baseOpts, model: 'opencode/big-pickle' });
    expect(spec.args).toEqual(['-m', 'opencode/big-pickle']);
  });
});

// ---------------------------------------------------------------------------
// OpenCodeProvider static fields
// ---------------------------------------------------------------------------

describe('OpenCodeProvider static fields', () => {
  test('name is "opencode"', () => {
    expect(OpenCodeProvider.name).toBe('opencode');
  });

  test('stopEventName is "session.status"', () => {
    expect(OpenCodeProvider.stopEventName).toBe('session.status');
  });

  test('turnStartEvent is "turn-start", written when a submitted prompt starts a turn', () => {
    expect(OpenCodeProvider.turnStartEvent).toBe('turn-start');
  });

  test('startupDialogs is an empty array', () => {
    expect(OpenCodeProvider.startupDialogs).toEqual([]);
  });

  test('readyMatch matches "Ask anything..."', () => {
    expect(OpenCodeProvider.readyMatch?.test('Ask anything...')).toBe(true);
  });

  test('readyMatch matches "Build · "', () => {
    expect(OpenCodeProvider.readyMatch?.test('Build · ')).toBe(true);
  });

  test('readyMatch does not match unrelated strings', () => {
    expect(OpenCodeProvider.readyMatch?.test('some random text')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// OpenCodeProvider.extractUsage — an export carries one assistant message per
// API call, each with info.tokens and info.modelID. The newest turn is every
// assistant message after the last user message.
// ---------------------------------------------------------------------------

type OcTokens = {
  total?: number;
  input?: number;
  output?: number;
  reasoning?: number;
  cache?: { write?: number; read?: number };
};

function makeExportWithUsage(
  messages: Array<{ role: string; tokens?: OcTokens; modelID?: string }>,
): string {
  return JSON.stringify({
    info: {
      id: 'ses_abc123',
      slug: 'test-session',
      projectID: 'global',
      directory: '/tmp/test',
      title: 'Test session',
      model: { id: 'big-pickle', providerID: 'opencode', variant: 'default' },
      version: '1.15.12',
    },
    messages: messages.map((m) => ({
      info: {
        role: m.role,
        ...(m.modelID !== undefined ? { modelID: m.modelID } : {}),
        ...(m.tokens !== undefined ? { tokens: m.tokens } : {}),
      },
      parts: [{ type: 'text', text: m.role }],
    })),
  });
}

function opencodeUsage(content: string) {
  if (OpenCodeProvider.extractUsage === undefined) {
    throw new Error('opencode has no extractUsage');
  }
  return OpenCodeProvider.extractUsage(content);
}

describe('OpenCodeProvider.extractUsage', () => {
  test('reads tokens and model from the newest assistant message', () => {
    const content = makeExportWithUsage([
      { role: 'user' },
      {
        role: 'assistant',
        modelID: 'big-pickle',
        tokens: {
          total: 100,
          input: 80,
          output: 10,
          reasoning: 0,
          cache: { write: 3, read: 10 },
        },
      },
    ]);
    expect(opencodeUsage(content)).toEqual({
      inputTokens: 80,
      outputTokens: 10,
      cacheReadTokens: 10,
      cacheWriteTokens: 3,
      model: 'big-pickle',
    });
  });

  test('sums every assistant message after the last user message', () => {
    const content = makeExportWithUsage([
      { role: 'user' },
      {
        role: 'assistant',
        modelID: 'old-model',
        tokens: { input: 1000, output: 100, cache: { write: 0, read: 500 } },
      },
      { role: 'user' },
      {
        role: 'assistant',
        modelID: 'big-pickle',
        tokens: { input: 200, output: 20, cache: { write: 0, read: 50 } },
      },
      {
        role: 'assistant',
        modelID: 'big-pickle',
        tokens: { input: 300, output: 30, cache: { write: 5, read: 70 } },
      },
    ]);
    expect(opencodeUsage(content)).toEqual({
      inputTokens: 500,
      outputTokens: 50,
      cacheReadTokens: 120,
      cacheWriteTokens: 5,
      model: 'big-pickle',
    });
  });

  test('an assistant message without tokens contributes nothing', () => {
    const content = makeExportWithUsage([
      { role: 'user' },
      { role: 'assistant', modelID: 'big-pickle' },
    ]);
    expect(opencodeUsage(content)).toBeUndefined();
  });

  test('malformed input yields undefined', () => {
    expect(opencodeUsage('not json')).toBeUndefined();
    expect(opencodeUsage('')).toBeUndefined();
  });
});
