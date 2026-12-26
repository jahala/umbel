/**
 * --permission-mode passthrough for the claude provider.
 *
 * An autonomous worker (driven by a conductor like pleach) cannot answer
 * permission prompts — anything the curated allowedTools list misses (notably
 * MCP tools, whose names are unknowable in advance) blocks the turn. claude's
 * own `--permission-mode bypassPermissions` is the escape; umbel passes it
 * through. Safety for autonomous use is external (sandbox + audit), not prompts.
 */
import { describe, expect, test } from 'bun:test';
import { ClaudeProvider } from '../../src/core/providers/claude.ts';
import { claudeSettings } from '../../src/core/providers/claude-settings.ts';
import { launchOptions } from '../support/launch.ts';

describe('claudeSettings — permissionMode', () => {
  test('sets permissions.defaultMode when permissionMode given', () => {
    const json = claudeSettings(launchOptions({ permissionMode: 'bypassPermissions' }));
    const settings = JSON.parse(json) as { permissions?: { defaultMode?: string } };
    expect(settings.permissions?.defaultMode).toBe('bypassPermissions');
  });

  test('omits defaultMode when permissionMode absent', () => {
    const json = claudeSettings(launchOptions());
    const settings = JSON.parse(json) as { permissions?: { defaultMode?: string } };
    expect(settings.permissions?.defaultMode).toBeUndefined();
  });

  test('coexists with allowedTools (allow + defaultMode together)', () => {
    const json = claudeSettings(
      launchOptions({ allowedTools: 'Read,Bash', permissionMode: 'acceptEdits' }),
    );
    const settings = JSON.parse(json) as {
      permissions?: { allow?: string[]; defaultMode?: string };
    };
    expect(settings.permissions?.allow).toEqual(['Read', 'Bash']);
    expect(settings.permissions?.defaultMode).toBe('acceptEdits');
  });
});

describe('ClaudeProvider.buildLaunch — permissionMode', () => {
  test('embeds defaultMode in the --settings JSON', () => {
    const spec = ClaudeProvider.buildLaunch(launchOptions({ permissionMode: 'bypassPermissions' }));
    const idx = spec.args.indexOf('--settings');
    expect(idx).toBeGreaterThanOrEqual(0);
    const settings = JSON.parse(spec.args[idx + 1] as string) as {
      permissions?: { defaultMode?: string };
    };
    expect(settings.permissions?.defaultMode).toBe('bypassPermissions');
  });
});

describe('spawn guard — permissionMode (claude + codex)', () => {
  test('a provider without permissionMode support (gemini) throws', async () => {
    const { spawn } = await import('../../src/operations/spawn/spawn.ts');
    const { UmbelUsageError } = await import('../../src/core/errors.ts');
    await expect(
      spawn({ name: 'x', cwd: '/tmp', provider: 'gemini', permissionMode: 'bypassPermissions' }),
    ).rejects.toBeInstanceOf(UmbelUsageError);
  });

  test('codex rejects a permission mode other than bypassPermissions', async () => {
    // codex maps only the unattended `bypassPermissions` intent (→ its
    // approvals+sandbox bypass); claude's other named modes are meaningless there.
    const { spawn } = await import('../../src/operations/spawn/spawn.ts');
    const { UmbelUsageError } = await import('../../src/core/errors.ts');
    await expect(
      spawn({ name: 'x', cwd: '/tmp', provider: 'codex', permissionMode: 'acceptEdits' }),
    ).rejects.toBeInstanceOf(UmbelUsageError);
  });
});
