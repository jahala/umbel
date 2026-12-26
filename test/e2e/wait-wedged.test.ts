import { describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { bench } from '../support/bench.ts';
import { turn, umbel } from '../support/cli.ts';
import { FIXTURES, spawnWorker } from '../support/fakes.ts';

// A wedged worker is a failure and a busy one is not, and a conductor learns
// which from the CLI alone: exit code and JSON. A turn the provider refused is
// 122 with the provider's words, every source still is 123 with a message naming the
// sources, and a silent pane over a working subagent is a normal stop.

const at = bench();
const ROOT = join(import.meta.dir, '..', '..');
const REFUSED = join(FIXTURES, 'refused/claude-2.1.358-500.json');

async function turnOf(fake: Record<string, string>, idleTimeout: string) {
  const w = await spawnWorker(at, { fake });
  const startedAt = Date.now();
  const flags = ['--idle-timeout', idleTimeout, '--timeout', '30s'];
  const { code, stdout } = await turn(w.name, 'go', w.env, flags);
  const lines = stdout.trim().split('\n');
  expect(lines).toHaveLength(1);
  const json = JSON.parse(lines[0] ?? '') as { reason: string; message?: string };
  return { code, json, elapsedMs: Date.now() - startedAt };
}

describe('umbel wait --json --idle-timeout — wedged vs busy through the CLI', () => {
  test('a turn the provider refused exits 122 with provider-error and its words', async () => {
    // The threshold is above the deadline, so nothing but the refusal can settle it.
    const r = await turnOf({ FAKE_CLAUDE_REFUSED: REFUSED }, '60s');

    expect(r.json.reason).toBe('provider-error');
    expect(r.json.message).toStartWith('API Error: 500 Internal server error.');
    expect(r.code).toBe(122);
  });

  test('a hung worker exits 123 with idle and a message naming the sources', async () => {
    const r = await turnOf({ FAKE_CLAUDE_HANG_MS: '8000' }, '1500ms');

    expect(r.json.reason).toBe('idle');
    const message = r.json.message ?? '';
    expect(message).toMatch(/^idle \d+(?:\.\d+)?s: /);
    for (const source of ['pane', 'events', 'transcript']) {
      expect(message).toMatch(new RegExp(`\\b${source} still \\d+(?:\\.\\d+)?s\\b`));
    }
    expect(message).toMatch(/\bsubagents (none|still \d+(?:\.\d+)?s)\b/);
    expect(r.code).toBe(123);
  });

  test('a silent pane over a working subagent exits 0 with stop', async () => {
    const r = await turnOf({ FAKE_CLAUDE_SUBAGENT_MS: '4000' }, '1500ms');

    expect(r.json.reason).toBe('stop');
    expect(r.code).toBe(0);
  });

  test('an unanswered model request holds the idle net until the answer arrives', async () => {
    // Nothing moves on the pane, in the events dir or in the transcript while
    // the request is in flight. The idle net must read the transcript's
    // unanswered api-request entry and keep waiting, then settle stop when the
    // answer lands (umbel#117).
    const r = await turnOf({ FAKE_CLAUDE_INFLIGHT_MS: '4000' }, '1500ms');

    expect(r.json.reason).toBe('stop');
    expect(r.code).toBe(0);
    // The silence outlasted the idle threshold: only the in-flight request
    // kept the net from settling.
    expect(r.elapsedMs).toBeGreaterThanOrEqual(3500);
  });
});

describe('the exit code 122 is documented', () => {
  test('umbel --help lists 122 provider-error', async () => {
    const r = await umbel(['--help']);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/^\s*122\s+wait provider-error\b/m);
  });

  test('docs/cli-reference.md lists 122 in its table of exit codes and in the one of wait', async () => {
    const doc = await readFile(join(ROOT, 'docs', 'cli-reference.md'), 'utf8');
    expect(doc).toMatch(/^\| 122 \| `wait` provider-error\b/m);
    expect(doc).toMatch(/^\| provider-error \| 122 \|/m);
  });
});
