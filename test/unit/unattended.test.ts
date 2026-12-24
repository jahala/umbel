/**
 * `unattended` — the neutral contract term for "no human will be prompted".
 *
 * A fleet worker running in a disposable worktree has nobody to answer a
 * permission prompt: it wedges until the wait deadline and the run is lost.
 * Every provider has its own name for the escape, so the contract carries the
 * intent and each adapter maps it. Flags below are verified against the
 * installed binaries' --help, not assumed.
 *
 * Safety for unattended use is external — throwaway worktree, publish through a
 * gate, quarantine — never the prompt.
 */
import { describe, expect, test } from 'bun:test';
import { ClaudeProvider } from '../../src/core/providers/claude.ts';
import { claudeSettings } from '../../src/core/providers/claude-settings.ts';
import { CodexProvider } from '../../src/core/providers/codex.ts';
import { GeminiProvider } from '../../src/core/providers/gemini.ts';
import { OpenCodeProvider } from '../../src/core/providers/opencode.ts';
import { launchOptions } from '../support/launch.ts';

function geminiArgs(unattended?: boolean): string[] {
  return GeminiProvider.buildLaunch(
    launchOptions({ ...(unattended !== undefined ? { unattended } : {}) }),
  ).args;
}

describe('unattended — every provider declares whether it can run with no human', () => {
  // Declared, not inferred: spawn fails fast at dispatch on a provider that
  // cannot, rather than accepting the spawn and wedging at wait.
  test('all four providers declare unattended support', () => {
    for (const p of [ClaudeProvider, CodexProvider, GeminiProvider, OpenCodeProvider]) {
      expect(p.supportsUnattended).toBe(true);
    }
  });
});

describe('unattended — per-provider flag mapping', () => {
  test('claude bypasses permission checks via its settings default mode', () => {
    const json = claudeSettings(launchOptions({ unattended: true }));
    const settings = JSON.parse(json) as { permissions?: { defaultMode?: string } };
    expect(settings.permissions?.defaultMode).toBe('bypassPermissions');
  });

  test('claude leaves the default mode alone when attended', () => {
    const json = claudeSettings(launchOptions());
    const settings = JSON.parse(json) as { permissions?: { defaultMode?: string } };
    expect(settings.permissions?.defaultMode).toBeUndefined();
  });

  test('codex bypasses approvals and sandbox', () => {
    const spec = CodexProvider.buildLaunch(launchOptions({ unattended: true }));
    expect(spec.args).toContain('--dangerously-bypass-approvals-and-sandbox');
  });

  test('gemini auto-approves every tool', () => {
    expect(geminiArgs(true)).toContain('--approval-mode');
    expect(geminiArgs(true)).toContain('yolo');
  });

  test('gemini prompts normally when attended', () => {
    expect(geminiArgs()).not.toContain('--approval-mode');
  });

  test('opencode auto-approves permissions', () => {
    const spec = OpenCodeProvider.buildLaunch(launchOptions({ unattended: true }));
    expect(spec.args).toContain('--auto');
  });

  test('opencode prompts normally when attended', () => {
    const spec = OpenCodeProvider.buildLaunch(launchOptions());
    expect(spec.args).not.toContain('--auto');
  });
});

// A question in a dialog waits for a person at the keys, with a prompt that no
// unattended flag covers. Without the tool the worker asks in its answer.
describe('no provider opens a question dialog', () => {
  test('claude is started without AskUserQuestion, whatever else it may do', () => {
    for (const options of [{}, { unattended: true }, { allowedTools: 'Read' }]) {
      const { args } = ClaudeProvider.buildLaunch(launchOptions(options));
      const settings = JSON.parse(args[args.indexOf('--settings') + 1] ?? '{}');
      expect(settings.permissions.deny).toEqual(['AskUserQuestion']);
    }
  });

  test("opencode denies it beside the caller's own permissions", () => {
    const denied = (value?: string): unknown =>
      JSON.parse(
        OpenCodeProvider.reconcileEnv?.(value === undefined ? {} : { OPENCODE_PERMISSION: value })
          .OPENCODE_PERMISSION ?? 'null',
      );
    expect(denied()).toEqual({ question: 'deny' });
    expect(denied('{"bash":"ask"}')).toEqual({ bash: 'ask', question: 'deny' });
    expect(denied('not json')).toEqual({ question: 'deny' });
  });

  test('gemini leaves its tool out', () => {
    const [file] = GeminiProvider.buildLaunch(launchOptions()).files;
    const settings = JSON.parse(file !== undefined && 'content' in file ? file.content : '{}');
    expect(settings.tools).toEqual({ exclude: ['ask_user'] });
  });
});
