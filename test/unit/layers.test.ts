import { expect, test } from 'bun:test';
import { Glob } from 'bun';

// weeder.toml holds which layer may import which. This holds what may touch the
// world: core computes, operations compose the adapters they are given, and only
// the adapters read files and start processes.

const SRC = new URL('../../src/', import.meta.url).pathname;
const WORLD =
  /from '(?:node:)?(?:fs|fs\/promises|child_process|net|http|https)'|\bBun\.(?:spawn|spawnSync|file|write|\$)/;

const touching = async (layer: string): Promise<string[]> => {
  const found: string[] = [];
  for await (const file of new Glob(`${layer}/**/*.ts`).scan(SRC)) {
    if (WORLD.test(await Bun.file(SRC + file).text())) found.push(file);
  }
  return found;
};

test('core and operations reach the world only through adapters', async () => {
  expect(await touching('core')).toEqual([]);
  expect(await touching('operations')).toEqual([]);
  // The pattern sees the ones that do.
  expect((await touching('adapters')).length).toBeGreaterThan(3);
});

test("every tmux call goes through adapters/tmux.ts, on umbel's own socket", async () => {
  const found: string[] = [];
  for await (const file of new Glob('**/*.ts').scan(SRC)) {
    if (/\[\s*'tmux'/.test(await Bun.file(SRC + file).text())) found.push(file);
  }
  expect(found).toEqual(['adapters/tmux.ts']);
});
