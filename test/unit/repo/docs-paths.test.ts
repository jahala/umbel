import { describe, expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

// A document that sends its reader to a file that has moved is worse than one that says
// nothing. Reviews are left out of the second test: they name the files of their day.

const ROOT = join(import.meta.dir, '../../..');
const pagesIn = (dir: string): string[] =>
  readdirSync(join(ROOT, dir))
    .filter((file) => file.endsWith('.md'))
    .map((file) => join(dir, file));
const LIVING = [...pagesIn('.'), ...pagesIn('docs'), ...pagesIn('docs/evidence')];
const read = (page: string): string => readFileSync(join(ROOT, page), 'utf8');

describe('the documents', () => {
  test.each([...LIVING, ...pagesIn('docs/reviews')])('%s links to files that exist', (page) => {
    const links = [...read(page).matchAll(/\]\(([^)\s#]+)(?:#[^)]*)?\)/g)].map((m) => m[1] ?? '');
    const local = links.filter((link) => !/^[a-z]+:/.test(link));
    expect(local.filter((link) => !existsSync(join(ROOT, dirname(page), link)))).toEqual([]);
  });

  test.each(LIVING)('%s names source files that exist', (page) => {
    const named = [
      ...read(page).matchAll(
        /`((?:src\/|test\/|scripts\/)?[\w-]+\/[\w./-]+\.(?:ts|js|json|sh))\b/g,
      ),
    ].map((m) => m[1] ?? '');
    // src/ is left off where a page is about nothing else.
    const layers = /^(faces|operations|adapters|core)\//;
    const paths = named
      .filter((path) => layers.test(path) || /^(src|test|scripts)\//.test(path))
      .map((path) => (layers.test(path) ? `src/${path}` : path));
    expect(paths.filter((path) => !existsSync(join(ROOT, path)))).toEqual([]);
  });
});
