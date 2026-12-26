import {
  CLI_HOME_VARS,
  confineScript,
  mayWrite,
  TEMP_DIRS,
  within,
  writeRules,
} from '../../core/confine.ts';
import { ReadOnlyUnavailableError } from '../../core/errors.ts';
import type { Deps } from '../deps.ts';

// The script that holds a worker to reading, tried once before anything is made
// for it: a worker that only looked confined would be worse than none
// (umbel#92). Throws ReadOnlyUnavailableError where the promise cannot be kept.
export async function readOnlyScript(
  d: Deps,
  worker: {
    realCwd: string;
    env: Record<string, string>;
    home: string;
    stateDir: string;
  },
): Promise<string> {
  const { env, realCwd } = worker;
  const [[home = worker.home], [stateDir = worker.stateDir], open, repository] = await Promise.all([
    d.confine.realPaths([worker.home]),
    d.confine.realPaths([worker.stateDir]),
    d.confine.realPaths(
      [...TEMP_DIRS, env.TMPDIR, ...CLI_HOME_VARS.map((name) => env[name])].filter(
        (path): path is string => path !== undefined && path !== '',
      ),
    ),
    repositoryPaths(d, realCwd),
  ]);
  if (repository.some((path) => within(home, path))) {
    throw new ReadOnlyUnavailableError(
      `${realCwd} holds the home directory, where the worker's CLI keeps its own state`,
    );
  }

  const homeEntries = await d.confine.homeEntries(home);
  const rules = writeRules({ home, homeEntries, open, repository, stateDir });
  if (repository.some((path) => mayWrite(rules, path))) {
    throw new ReadOnlyUnavailableError(`${realCwd} lies in umbel's own state, ${stateDir}`);
  }

  const script = confineScript(d.confine.platform, rules);
  if (script === undefined) {
    throw new ReadOnlyUnavailableError(
      `umbel has no way to refuse writes on ${d.confine.platform}`,
    );
  }
  const refusal = await d.confine.trial(script);
  if (refusal !== undefined) {
    const needs = d.confine.platform === 'linux' ? ' Is bubblewrap (bwrap) installed?' : '';
    throw new ReadOnlyUnavailableError(
      `this machine could not confine a command (${refusal}).${needs}`,
    );
  }
  return script;
}

async function repositoryPaths(d: Deps, realCwd: string): Promise<string[]> {
  const paths = await d.git.repoPaths(realCwd).catch((err: unknown) => {
    throw new ReadOnlyUnavailableError(
      `git could not say what the repository holds. ${err instanceof Error ? err.message : String(err)}`,
    );
  });
  return await d.confine.realPaths([realCwd, ...paths]);
}
