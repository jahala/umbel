import * as confine from '../adapters/confine.ts';
import * as exec from '../adapters/exec.ts';
import * as git from '../adapters/git.ts';
import * as hooks from '../adapters/hooks/install.ts';
import * as hostExec from '../adapters/host-exec.ts';
import * as launchFiles from '../adapters/launch-files.ts';
import * as procs from '../adapters/procs.ts';
import * as claims from '../adapters/state/claims.ts';
import * as hostState from '../adapters/state/hosts.ts';
import * as fsState from '../adapters/state/index.ts';
import * as tmux from '../adapters/tmux.ts';

// ---------------------------------------------------------------------------
// Deps — default adapter wirings for operations
// ---------------------------------------------------------------------------

export const defaultDeps = {
  tmux,
  claims,
  fs: fsState,
  hooks,
  // Operations run commands through `run`; a host call uses exec.execute
  // directly, from adapters/host-exec.ts.
  exec: { run: exec.run },
  launchFiles,
  procs,
  git,
  confine,
  hostState,
  hostExec,
};

export type Deps = typeof defaultDeps;
