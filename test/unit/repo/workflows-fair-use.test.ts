import { expect, test } from 'bun:test';
import { Glob } from 'bun';
import { parse } from 'yaml';

// GitHub's terms allow hosted runners for the production, testing, deployment
// or publication of this repository, without undue burden. A timer runs whether
// or not anything changed, and a job without a limit may hang for six hours.

const WORKFLOWS = new URL('../../../.github/workflows/', import.meta.url).pathname;

interface Workflow {
  on: Record<string, unknown>;
  jobs: Record<string, { 'timeout-minutes'?: number }>;
}

const workflows = await Promise.all(
  [...new Glob('*.{yml,yaml}').scanSync(WORKFLOWS)]
    .sort()
    .map(
      async (file) => [file, parse(await Bun.file(WORKFLOWS + file).text()) as Workflow] as const,
    ),
);

test('no workflow runs on a timer', () => {
  expect(workflows.length).toBeGreaterThan(0);
  expect(workflows.filter(([, w]) => 'schedule' in w.on).map(([file]) => file)).toEqual([]);
});

test('every job has a time limit of 20 minutes or less', () => {
  const unbounded = workflows.flatMap(([file, w]) =>
    Object.entries(w.jobs)
      .filter(([, job]) => !((job['timeout-minutes'] ?? Number.POSITIVE_INFINITY) <= 20))
      .map(([name]) => `${file}: ${name}`),
  );
  expect(unbounded).toEqual([]);
});
