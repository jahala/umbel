import { workerSmoke } from '../suite.ts';

// A free model that needs no key. opencode keeps one database for every version of
// itself, so a run on the person's own can meet a schema it cannot read.
workerSmoke({
  provider: 'opencode',
  model: 'opencode/big-pickle',
  ownDirs: ['XDG_DATA_HOME', 'XDG_CONFIG_HOME'],
});
