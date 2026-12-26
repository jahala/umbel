import { beforeAll, describe } from 'bun:test';
import { join } from 'node:path';
import type { Env } from '../../src/core/env.ts';
import { type Bench, bench } from '../support/bench.ts';
import { type Run, umbel } from '../support/cli.ts';
// ---------------------------------------------------------------------------
// The smoke suite runs real CLIs on real accounts, so it only runs when asked
// ---------------------------------------------------------------------------

export function smokeDescribe(provider: string, name: string, body: () => void): void {
  if (process.env.UMBEL_SMOKE !== '1') {
    describe.skip(`[smoke] skipped (UMBEL_SMOKE != 1): ${name}`, body);
  } else if (Bun.which(provider) === null) {
    describe.skip(`[smoke] skipped (${provider} binary not found): ${name}`, body);
  } else {
    describe(name, body);
  }
}

export interface SmokeBench extends Bench {
  env: Bench['env'] & Env;
  umbel(args: string[], stdin?: string): Promise<Run>;
}

// The bench of a describe, for a real CLI. `ownDirs` are variables that name a folder,
// each pointed at an empty one here so that the worker meets no state of the person
// running the suite.
export function smokeBench(ownDirs: readonly string[] = []): SmokeBench {
  const at = bench('describe');
  beforeAll(() => {
    Object.assign(at.env, Object.fromEntries(ownDirs.map((name) => [name, join(at.root, name)])));
  });
  return Object.assign(at, {
    umbel: (args: string[], stdin?: string) => umbel(args, at.env, { stdin }),
  });
}
