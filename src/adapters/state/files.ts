import { randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, realpath, rename, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { mapLimit } from '../../core/map-limit.ts';

// Files as umbel reads and writes them, whoever they belong to.

export const READ_AT_ONCE = 64;

// A file's mtime in ms, 0 when it does not exist.
export async function fileMtime(path: string): Promise<number> {
  try {
    return (await stat(path)).mtimeMs;
  } catch {
    return 0;
  }
}

// The path with its symlinks resolved, undefined when nothing is there.
export async function realPath(path: string): Promise<string | undefined> {
  return await realpath(path).catch(() => undefined);
}

// The newest mtime among a path and, for a directory, its entries: an append
// changes the file and not the directory. 0 when absent.
export async function newestMtime(path: string): Promise<number> {
  const own = await fileMtime(path);
  if (own === 0) return 0;
  const entries = await readdir(path).catch(() => []);
  const mtimes = await Promise.all(entries.map((entry) => fileMtime(join(path, entry))));
  return Math.max(own, ...mtimes);
}

// A file umbel does not own (a transcript), undefined when it does not exist.
export async function readTextFile(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}

// The newest bytes of a transcript. status asks every live worker which model it
// runs and whether a request is in flight, and a codex rollout can run to
// hundreds of megabytes; both answers are written at the end of a turn, so the
// tail is enough. A partial first line parses to nothing and is skipped by the
// providers' line readers (umbel#69).
const TRANSCRIPT_TAIL_BYTES = 256 * 1024;

export async function readTextTail(
  path: string,
  maxBytes = TRANSCRIPT_TAIL_BYTES,
): Promise<string | undefined> {
  const file = Bun.file(path);
  if (!(await file.exists())) return undefined;
  return await file.slice(Math.max(0, file.size - maxBytes)).text();
}

// A reader of a state file is a separate umbel invocation with no lock to take,
// so the file is written beside its target and renamed over it. The random part
// keeps two writers in one millisecond out of each other's file.
export async function writeJson(dir: string, file: string, value: unknown): Promise<void> {
  await mkdir(dir, { recursive: true });
  await replaceJson(dir, file, value);
}

// The same into a folder that has to be there already: ENOENT when it is not.
export async function replaceJson(dir: string, file: string, value: unknown): Promise<void> {
  const tmp = join(dir, `.${file}.tmp.${randomBytes(4).toString('hex')}`);
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  await rename(tmp, join(dir, file));
}

export const fileExists = async (path: string): Promise<boolean> => await Bun.file(path).exists();

interface StoredFile {
  path: string;
  bytes: number;
  writtenAt: number;
}

// Every file below a directory, sorted by path.
export async function filesUnder(dir: string): Promise<StoredFile[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true }).catch(() => []);
  const paths = entries.filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name));
  return await mapLimit(paths.sort(), READ_AT_ONCE, async (path) => {
    const { size, mtimeMs } = await stat(path);
    return { path, bytes: size, writtenAt: mtimeMs };
  });
}
