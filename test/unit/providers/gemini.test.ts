import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ProviderUnknownError } from '../../../src/core/errors.ts';
import { GeminiProvider } from '../../../src/core/providers/gemini.ts';
import { getProvider, PROVIDERS } from '../../../src/core/providers/registry.ts';
import { HOOKS, launchOptions } from '../../support/launch.ts';

// launchSpec.files is a union (content | symlinkTo | copyFrom); Gemini only ever
// emits content entries, so narrow before reading .content.
type LaunchFile = ReturnType<typeof GeminiProvider.buildLaunch>['files'][number];
function fileContent(f: LaunchFile | undefined): string {
  return f !== undefined && 'content' in f ? f.content : '';
}

// ---------------------------------------------------------------------------
// GeminiProvider.buildLaunch
// ---------------------------------------------------------------------------

describe('GeminiProvider.buildLaunch', () => {
  test('returns bin=gemini', () => {
    const spec = GeminiProvider.buildLaunch(launchOptions());
    expect(spec.bin).toBe('gemini');
  });

  test('with model, --model flag is included', () => {
    const spec = GeminiProvider.buildLaunch(launchOptions({ model: 'gemini-2.5-pro' }));
    expect(spec.args).toContain('--model');
    expect(spec.args).toContain('gemini-2.5-pro');
  });

  test('without model, --model flag is absent', () => {
    const spec = GeminiProvider.buildLaunch(launchOptions());
    expect(spec.args).not.toContain('--model');
  });

  // The dialog about trusting the folder restarts the CLI, and umbel's caller
  // named the folder.
  test('the folder is trusted for the session', () => {
    expect(GeminiProvider.buildLaunch(launchOptions()).args).toEqual(['--skip-trust']);
  });

  // gemini 0.46.0 runs no hook from a project's settings, and a file there would
  // replace the project's own.
  test("the hooks go in umbel's state directory, where gemini is told to look first", () => {
    const spec = GeminiProvider.buildLaunch(
      launchOptions({ cwd: '/repo', realCwd: '/repo', stateDir: '/state' }),
    );
    const path = '/state/gemini/system-defaults.json';
    expect(spec.env).toEqual({ GEMINI_CLI_SYSTEM_DEFAULTS_PATH: path });
    expect(spec.files.map((file) => file.path)).toEqual([path]);
  });

  test('each event of a turn runs its own script, with a timeout in milliseconds', () => {
    const { hooks } = JSON.parse(
      fileContent(GeminiProvider.buildLaunch(launchOptions()).files[0]),
    ) as { hooks: Record<string, Array<{ hooks: Array<Record<string, unknown>> }>> };
    const commands = Object.entries(hooks).map(([event, groups]) => [
      event,
      groups[0]?.hooks[0]?.command,
    ]);
    expect(Object.fromEntries(commands)).toEqual({
      SessionStart: HOOKS.bindScriptPath,
      BeforeAgent: HOOKS.turnStartScriptPath,
      AfterAgent: HOOKS.stopScriptPath,
      Notification: HOOKS.notifyScriptPath,
    });
    expect(hooks.AfterAgent?.[0]?.hooks[0]).toMatchObject({ type: 'command', timeout: 60000 });
  });
});

// The screens are recorded from 0.46.0.
describe('GeminiProvider and its screens', () => {
  const screen = (name: string): string =>
    readFileSync(join(import.meta.dir, '../../fixtures/gemini', name), 'utf8');

  test('ready is the empty input box, in either approval mode', () => {
    expect(GeminiProvider.readyMatch?.test(screen('0.46.0-ready.txt'))).toBe(true);
    expect(GeminiProvider.readyMatch?.test(screen('0.46.0-ready-yolo.txt'))).toBe(true);
    expect(GeminiProvider.readyMatch?.test(screen('0.46.0-permission.txt'))).toBe(false);
  });

  test('a permission prompt is a dialog of numbered options, and the main screen is not', () => {
    expect(GeminiProvider.optionDialog?.test(screen('0.46.0-permission.txt'))).toBe(true);
    expect(GeminiProvider.optionDialog?.test(screen('0.46.0-ready.txt'))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// GeminiProvider.stopEventName
// ---------------------------------------------------------------------------

describe('GeminiProvider.stopEventName', () => {
  test('is AfterAgent (not Stop)', () => {
    expect(GeminiProvider.stopEventName).toBe('AfterAgent');
  });
});

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

describe('PROVIDERS registry', () => {
  test('gemini is registered', () => {
    expect(PROVIDERS.gemini).toBeDefined();
    expect(PROVIDERS.gemini).toBe(GeminiProvider);
  });
});

describe('getProvider', () => {
  test('returns GeminiProvider for "gemini"', () => {
    const provider = getProvider('gemini');
    expect(provider).toBe(GeminiProvider);
  });

  test('getProvider("gemini") stopEventName is AfterAgent', () => {
    expect(getProvider('gemini').stopEventName).toBe('AfterAgent');
  });

  test('throws ProviderUnknownError for unknown provider', () => {
    expect(() => getProvider('not-a-real-provider')).toThrow(ProviderUnknownError);
  });
});
