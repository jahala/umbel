import { describe as bunDescribe } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { kill } from '../../src/operations/kill.ts';

// ---------------------------------------------------------------------------
// Provider-aware gating
// ---------------------------------------------------------------------------

export type Provider = 'claude' | 'codex' | 'gemini' | 'opencode';

function smokeEnabledFor(provider: Provider): boolean {
  return process.env.UMBEL_SMOKE === '1' && Bun.which(provider) !== null;
}

function skipReasonFor(provider: Provider): string {
  if (process.env.UMBEL_SMOKE !== '1') return 'UMBEL_SMOKE != 1';
  return `${provider} binary not found`;
}

export function smokeDescribeFor(provider: Provider, name: string, body: () => void): void {
  if (smokeEnabledFor(provider)) {
    bunDescribe(name, body);
  } else {
    const reason = skipReasonFor(provider);
    bunDescribe.skip(`[smoke] skipped (${reason}): ${name}`, body);
  }
}

// ---------------------------------------------------------------------------
// claude defaults
// ---------------------------------------------------------------------------

export function smokeDescribe(name: string, body: () => void): void {
  smokeDescribeFor('claude', name, body);
}

// ---------------------------------------------------------------------------
// smokeName
// ---------------------------------------------------------------------------

export function smokeName(purpose: string): string {
  const suffix = randomBytes(3).toString('hex');
  return `smk-${purpose}-${suffix}`;
}

// ---------------------------------------------------------------------------
// CleanupGuard
// ---------------------------------------------------------------------------

export interface CleanupGuard {
  register(name: string): void;
  cleanup(): Promise<void>;
}

export function makeCleanupGuard(): CleanupGuard {
  const names: string[] = [];
  return {
    register(name: string): void {
      names.push(name);
    },
    // Purging: a smoke worker's tombstone is worth nothing once its test has
    // passed, and `kill` keeps the directory by default, so a plain kill would
    // silt up the real state root one run at a time.
    async cleanup(): Promise<void> {
      await Promise.all(
        names.splice(0).map((n) => kill({ name: n, purge: true }).catch(() => undefined)),
      );
    },
  };
}

// ---------------------------------------------------------------------------
// runCli — subprocess helper shared by all smoke files
// ---------------------------------------------------------------------------

const MAIN = new URL('../../src/main.ts', import.meta.url).pathname;

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export async function runCli(args: string[], stdinText?: string): Promise<RunResult> {
  const proc = Bun.spawn(['bun', 'run', MAIN, ...args], {
    stdin: stdinText !== undefined ? new TextEncoder().encode(stdinText) : 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env },
  });

  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);

  return { code: code ?? 1, stdout, stderr };
}
