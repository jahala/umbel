// ---------------------------------------------------------------------------
// confine: where a read-only worker may write (umbel#92)
// ---------------------------------------------------------------------------
//
// An auditor that can write can repair the tree it judges, and one told in its
// prompt to change nothing has switched a branch all the same. So the operating
// system refuses the write, for the CLI and for every process it starts. That
// holds for each provider alike, and a git command that moves HEAD is a write.
//
// Nothing may be written except where a CLI must: temporary directories, and
// its own state in the home directory. The repository comes after those, so it
// stays closed even when it lies inside one of them, and umbel's own state comes
// last, since the worker's hooks and its scratch directory live there.

export interface WriteRule {
  path: string;
  writable: boolean;
}

// Every path with its symlinks resolved: the system compares resolved paths.
export interface ConfineFacts {
  home: string;
  // What lies directly in the home directory.
  homeEntries: readonly { name: string; path: string }[];
  // Temporary directories, and homes the environment names for a CLI.
  open: readonly string[];
  // The worker's cwd, every worktree of its repository, and the git directory
  // they share.
  repository: readonly string[];
  stateDir: string;
}

// The environment variables that say where a CLI keeps its own files.
export const CLI_HOME_VARS: readonly string[] = [
  'CLAUDE_CONFIG_DIR',
  'CODEX_HOME',
  'XDG_CACHE_HOME',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_RUNTIME_DIR',
  'XDG_STATE_HOME',
];

export const TEMP_DIRS: readonly string[] = ['/tmp', '/var/tmp', '/var/folders'];

// Programs keep their own files under a dot name, or in ~/Library on a Mac.
// Everything else in a home directory is the person's.
const isProgramState = (name: string): boolean => name.startsWith('.') || name === 'Library';

export const within = (path: string, dir: string): boolean =>
  path === dir || path.startsWith(dir === '/' ? dir : `${dir}/`);

// PURE. The rules in order: the last one that covers a path decides. The home
// directory itself is open because a CLI replaces ~/.claude.json by renaming a
// new file over it.
export function writeRules(facts: ConfineFacts): WriteRule[] {
  const open = (path: string): WriteRule => ({ path, writable: true });
  const closed = (path: string): WriteRule => ({ path, writable: false });
  const own = facts.homeEntries.filter((e) => isProgramState(e.name));
  const personal = facts.homeEntries.filter((e) => !isProgramState(e.name));
  return [
    closed('/'),
    open('/dev'),
    open(facts.home),
    ...personal.map((e) => closed(e.path)),
    // A dot name can link into a personal folder, as a dotfiles repository does.
    ...own.map((e) => open(e.path)),
    ...facts.open.map(open),
    ...facts.repository.map(closed),
    open(facts.stateDir),
  ];
}

// PURE. May the worker write this path?
export function mayWrite(rules: readonly WriteRule[], path: string): boolean {
  return rules.findLast((rule) => within(path, rule.path))?.writable ?? true;
}

export const shellQuote = (text: string): string => `'${text.replaceAll("'", "'\\''")}'`;

// PURE. A script that runs its arguments under the rules, by the tool each
// system has for it: seatbelt on a Mac, bubblewrap on Linux. undefined on any
// other system. It execs, so the worker keeps its place in the process tree.
export function confineScript(platform: string, rules: readonly WriteRule[]): string | undefined {
  if (platform === 'darwin') {
    const profile = [
      '(version 1)',
      '(allow default)',
      ...rules.map(
        ({ path, writable }) =>
          `(${writable ? 'allow' : 'deny'} file-write* (subpath ${JSON.stringify(path)}))`,
      ),
    ].join('\n');
    return `#!/bin/sh\nexec /usr/bin/sandbox-exec -p ${shellQuote(profile)} "$@"\n`;
  }
  if (platform === 'linux') {
    const binds = rules.map(({ path, writable }) => {
      const how = path === '/dev' ? '--dev-bind' : writable ? '--bind' : '--ro-bind';
      return `  ${how} ${shellQuote(path)} ${shellQuote(path)} \\\n`;
    });
    return `#!/bin/sh\nexec bwrap \\\n${binds.join('')}  -- "$@"\n`;
  }
  return undefined;
}
