import { afterEach, beforeEach, expect, test } from 'bun:test';
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ownPath } from '../../src/adapters/hooks/own-path.ts';

// Homebrew keeps each version in a folder of its own, clears the old one away on an
// upgrade, and leaves a link that always leads to the newest (umbel#214).

let root = '';
let real = '';
let link = '';

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'umbel-own-path-')));
  real = join(root, 'Cellar/umbel/0.1.0/bin/umbel');
  link = join(root, 'bin/umbel');
  await mkdir(join(root, 'Cellar/umbel/0.1.0/bin'), { recursive: true });
  await mkdir(join(root, 'bin'));
  await writeFile(real, '#!/bin/sh\n');
  await chmod(real, 0o755);
  await symlink('../Cellar/umbel/0.1.0/bin/umbel', link);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

test('is the link umbel was started by, found on the PATH or named', () => {
  expect(ownPath({ argv0: 'umbel', real, path: join(root, 'bin'), cwd: '/' })).toBe(link);
  expect(ownPath({ argv0: link, real, path: '', cwd: '/' })).toBe(link);
  expect(ownPath({ argv0: './bin/umbel', real, path: '', cwd: root })).toBe(link);
});

test('is the real path when the name leads to another umbel, or nowhere', async () => {
  const other = join(root, 'other');
  await mkdir(other);
  await writeFile(join(other, 'umbel'), '#!/bin/sh\n');
  await chmod(join(other, 'umbel'), 0o755);
  expect(ownPath({ argv0: 'umbel', real, path: other, cwd: '/' })).toBe(real);
  expect(ownPath({ argv0: 'umbel', real, path: '', cwd: '/' })).toBe(real);
  expect(ownPath({ argv0: join(root, 'gone'), real, path: '', cwd: '/' })).toBe(real);
});
