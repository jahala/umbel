import { beforeEach, expect, test } from 'bun:test';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ownPath } from '../../src/adapters/hooks/own-path.ts';
import { bench } from '../support/bench.ts';

// Homebrew keeps each version in a folder of its own, clears the old one away on an
// upgrade, and leaves a link that always leads to the newest (umbel#214).

const at = bench();
let real = '';
let link = '';

beforeEach(async () => {
  real = join(at.root, 'Cellar/umbel/0.1.0/bin/umbel');
  link = join(at.root, 'bin/umbel');
  await mkdir(join(at.root, 'Cellar/umbel/0.1.0/bin'), { recursive: true });
  await mkdir(join(at.root, 'bin'));
  await writeFile(real, '#!/bin/sh\n', { mode: 0o755 });
  await symlink('../Cellar/umbel/0.1.0/bin/umbel', link);
});

test('is the link umbel was started by, found on the PATH or named', () => {
  expect(ownPath({ argv0: 'umbel', real, path: join(at.root, 'bin'), cwd: '/' })).toBe(link);
  expect(ownPath({ argv0: link, real, path: '', cwd: '/' })).toBe(link);
  expect(ownPath({ argv0: './bin/umbel', real, path: '', cwd: at.root })).toBe(link);
});

test('is the real path when the name leads to another umbel, or nowhere', async () => {
  const other = join(at.root, 'other');
  await mkdir(other);
  await writeFile(join(other, 'umbel'), '#!/bin/sh\n', { mode: 0o755 });
  expect(ownPath({ argv0: 'umbel', real, path: other, cwd: '/' })).toBe(real);
  expect(ownPath({ argv0: 'umbel', real, path: '', cwd: '/' })).toBe(real);
  expect(ownPath({ argv0: join(at.root, 'gone'), real, path: '', cwd: '/' })).toBe(real);
});
