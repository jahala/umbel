import { mkdir } from 'node:fs/promises';
import { run } from '../../src/adapters/exec.ts';

const AUTHOR = ['-c', 'user.email=umbel@example.invalid', '-c', 'user.name=umbel'];

// git in a repository a test made, as an author of its own.
export async function git(repo: string, ...args: string[]): Promise<string> {
  return (await run(['git', '-C', repo, ...AUTHOR, ...args])).trim();
}

// A repository with one empty commit.
export async function gitRepo(path: string): Promise<string> {
  await mkdir(path, { recursive: true });
  await run(['git', 'init', '-q', path]);
  await git(path, 'commit', '-q', '--allow-empty', '-m', 'init');
  return path;
}
