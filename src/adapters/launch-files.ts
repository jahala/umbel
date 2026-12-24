import { access, copyFile, mkdir, symlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { ProviderLaunchSpec } from '../core/providers/types.ts';

type LaunchFile = ProviderLaunchSpec['files'][number];

const exists = (path: string): Promise<boolean> =>
  access(path).then(
    () => true,
    () => false,
  );

// Links and copies can be made again by every worker that shares a provider home
// (codex's CODEX_HOME). A copy whose source is missing is skipped.
async function writeOne(file: LaunchFile): Promise<void> {
  await mkdir(dirname(file.path), { recursive: true });
  if ('symlinkTo' in file) {
    await symlink(file.symlinkTo, file.path).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'EEXIST') throw err;
    });
  } else if ('copyFrom' in file) {
    if (file.ifAbsent === true && (await exists(file.path))) return;
    if (await exists(file.copyFrom)) await copyFile(file.copyFrom, file.path);
  } else {
    await writeFile(file.path, file.content, { mode: file.mode ?? 0o644 });
  }
}

// Writes what a provider needs on disk before its CLI starts.
export async function write(files: readonly LaunchFile[]): Promise<void> {
  for (const file of files) await writeOne(file);
}
