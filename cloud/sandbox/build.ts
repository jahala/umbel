#!/usr/bin/env bun
// Stages the box image's inputs in cloud/sandbox/build/: umbel for
// linux-x64-baseline, and the spike's fake claude with its fixture.
import { copyFile, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

const HERE = import.meta.dir;
const ROOT = join(HERE, '..', '..');
const BUILD = join(HERE, 'build');

await rm(BUILD, { recursive: true, force: true });
await mkdir(join(BUILD, 'spike'), { recursive: true });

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

const fixtures = join(ROOT, 'test', 'fixtures');
await copyFile(join(fixtures, 'fake-claude.sh'), join(BUILD, 'spike', 'fake-claude.sh'));
await copyFile(
  join(fixtures, 'limit', 'claude-session-limit.txt'),
  join(BUILD, 'spike', 'claude-session-limit.txt'),
);
