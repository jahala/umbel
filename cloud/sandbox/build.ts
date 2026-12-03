#!/usr/bin/env bun
// Stages the box image's inputs in cloud/sandbox/build/: umbel for
// linux-x64-baseline. With --test, also the fake claude and its fixture, which
// only the host contract run's image (the Dockerfile's box-test stage) takes.
import { copyFile, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

const HERE = import.meta.dir;
const ROOT = join(HERE, '..', '..');
const BUILD = join(HERE, 'build');

const withTest = process.argv.includes('--test');

await rm(BUILD, { recursive: true, force: true });
await mkdir(BUILD, { recursive: true });

const built = Bun.spawn(
  [
    'bun',
    'build',
    '--compile',
    '--target=bun-linux-x64-baseline',
    '--minify',
    join(ROOT, 'src', 'main.ts'),
    '--outfile',
    join(BUILD, 'umbel'),
  ],
  { stdout: 'inherit', stderr: 'inherit' },
);
const code = await built.exited;
if (code !== 0) throw new Error(`bun build exited ${code}`);

if (withTest) {
  const fixtures = join(ROOT, 'test', 'fixtures');
  await mkdir(join(BUILD, 'test'), { recursive: true });
  await copyFile(join(fixtures, 'fake-claude.sh'), join(BUILD, 'test', 'fake-claude.sh'));
  await copyFile(
    join(fixtures, 'limit', 'claude-session-limit.txt'),
    join(BUILD, 'test', 'claude-session-limit.txt'),
  );
}
