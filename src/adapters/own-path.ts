import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';

// The path to write into a script that must still find this umbel later. The path it
// was started by, when that leads to the same file: Homebrew's link stays through an
// upgrade, while the folder it leads to is cleared away (umbel#214). Otherwise the
// file's own path.
export function ownPath(started: {
  argv0: string;
  real: string;
  path: string;
  cwd: string;
}): string {
  const { argv0, real, path, cwd } = started;
  const named = argv0.includes('/') ? resolve(cwd, argv0) : Bun.which(argv0, { PATH: path });
  if (named === null) return real;
  try {
    return realpathSync(named) === realpathSync(real) ? named : real;
  } catch {
    return real;
  }
}
