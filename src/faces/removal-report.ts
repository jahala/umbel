import type { KillManyOpts, KillResult } from '../operations/cleanup/kill.ts';
import type { PruneResult } from '../operations/cleanup/prune.ts';

// PURE. What `kill` and `prune` print for a person, one line per thing.

const asLines = (lines: readonly string[]): string => lines.map((line) => `${line}\n`).join('');

export function killReport(results: readonly KillResult[], asked: KillManyOpts): string {
  if (results.length === 0) return `no live sessions matched ${selectorLabel(asked)}\n`;
  return asLines(results.map(killLine));
}

function killLine({ name, outcome, error }: KillResult): string {
  switch (outcome) {
    case 'killed':
      return `killed ${name}`;
    case 'would-kill':
      return `would kill ${name}`;
    case 'already-dead':
      return `already dead ${name}`;
    case 'not-found':
      return `not found ${name}`;
    case 'failed':
      return `failed ${name}: ${error ?? 'unknown error'}`;
  }
}

function selectorLabel({ prefix, repo }: KillManyOpts): string {
  return [
    ...(prefix !== undefined ? [`--prefix ${prefix}`] : []),
    ...(repo !== undefined ? [`--repo ${repo}`] : []),
  ].join(' ');
}

export function pruneReport(swept: PruneResult, dryRun: boolean): string {
  const { removed, kept, live, notFound, runs, transcripts, refused } = swept;
  const took = dryRun ? 'would remove' : 'removed';
  const megabytes = transcripts.reduce((sum, { bytes }) => sum + bytes, 0) / 1e6;
  // The first two always, so an empty sweep still says what it did.
  const counts = [
    `${removed.length} ${dryRun ? 'to remove' : 'removed'}`,
    `${kept.length} kept`,
    runs.length > 0 && `${runs.length} workflow runs`,
    transcripts.length > 0 && `${transcripts.length} transcripts (${megabytes.toFixed(1)} MB)`,
    live.length > 0 && `${live.length} live`,
    notFound.length > 0 && `${notFound.length} not found`,
    refused.length > 0 && `${refused.length} not deleted`,
  ];
  return asLines([
    ...removed.map((name) => `${took} ${name}`),
    ...runs.map((id) => `${took} workflow run ${id}`),
    ...transcripts.map(({ provider, id }) => `${took} ${provider} transcript ${id}`),
    ...live.map((name) => `kept ${name} (live)`),
    ...notFound.map((name) => `not found ${name}`),
    ...refused.map(
      ({ provider, id, reason }) => `could not delete ${provider} transcript ${id}: ${reason}`,
    ),
    counts.filter((count) => count !== false).join(', '),
  ]);
}
