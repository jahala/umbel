import { expect, test } from 'bun:test';
import { Glob } from 'bun';

// Core computes, operations compose the adapters they are given, and only the
// adapters read files and start processes. weeder.toml tells the same order to
// the commit hook, which not every clone has.

const SRC = new URL('../../../src/', import.meta.url).pathname;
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

// Lowest first. A layer imports from itself and the ones before it.
const LAYERS = ['core', 'adapters', 'operations', 'faces'];

const upward = (file: string, text: string): string[] => {
  const layerOf = (path: string): number => LAYERS.indexOf(path.split('/')[0] ?? '');
  return [...text.matchAll(/(?:from|import) ?\(?'(\.[^']+)'/g)]
    .map(([, target = '']) => new URL(target, `file:///${file}`).pathname.slice(1))
    .filter((target) => layerOf(target) > layerOf(file))
    .map((target) => `${file} -> ${target}`);
};

test('imports point down', async () => {
  const found: string[] = [];
  for await (const file of new Glob(`{${LAYERS.join(',')}}/**/*.ts`).scan(SRC)) {
    found.push(...upward(file, await Bun.file(SRC + file).text()));
  }
  expect(found).toEqual([]);
  expect(
    upward('core/providers/x.ts', "import { spawn } from '../../../operations/spawn.ts';"),
  ).toEqual(['core/providers/x.ts -> operations/spawn.ts']);
});
