import { describe, expect, test } from 'bun:test';
import { execute } from '../../src/adapters/exec.ts';
import { type ConfineFacts, confineScript, mayWrite, writeRules } from '../../src/core/confine.ts';

// Where a read-only worker may write (umbel#92). What the operating system makes
// of the script is tested on a real one, in test/integration/spawn.read-only.test.ts.

const HOME = '/home/ada';
const entry = (name: string, path = `${HOME}/${name}`): { name: string; path: string } => ({
  name,
  path,
});

const facts = (extra: Partial<ConfineFacts> = {}): ConfineFacts => ({
  home: HOME,
  homeEntries: [entry('.claude'), entry('.claude.json'), entry('Library'), entry('code')],
  open: ['/tmp'],
  repository: ['/tmp/repo', '/tmp/repo-worktree'],
  stateDir: `${HOME}/.umbel`,
  ...extra,
});

describe('writeRules: what is open to a read-only worker', () => {
  const rules = writeRules(facts());

  test.each([
    ['a temporary file', '/tmp/note'],
    ["the CLI's own state", `${HOME}/.claude/projects/a.jsonl`],
    ['a file a CLI replaces in the home directory', `${HOME}/.claude.json.tmp`],
    ["a Mac program's state", `${HOME}/Library/Caches/x`],
    ['its session, scratch included', `${HOME}/.umbel/sessions/a/scratch/report.md`],
    ['a device', '/dev/null'],
  ])('%s', (_, path) => {
    expect(mayWrite(rules, path)).toBe(true);
  });

  test.each([
    ['the repository, inside a temporary directory', '/tmp/repo/README.md'],
    ['its git state', '/tmp/repo/.git/HEAD'],
    ['another worktree of it', '/tmp/repo-worktree/a.ts'],
    ['another project', `${HOME}/code/other/a.ts`],
    ['the system', '/usr/local/bin/x'],
  ])('and what is closed: %s', (_, path) => {
    expect(mayWrite(rules, path)).toBe(false);
  });

  test('a name that only begins like an open one is closed', () => {
    expect(mayWrite(rules, '/tmpfile')).toBe(false);
  });

  test('a dot name that links into a personal folder is open there, and nowhere beside it', () => {
    const linked = writeRules(
      facts({ homeEntries: [entry('.claude', `${HOME}/dotfiles/claude`), entry('dotfiles')] }),
    );
    expect(mayWrite(linked, `${HOME}/dotfiles/claude/a`)).toBe(true);
    expect(mayWrite(linked, `${HOME}/dotfiles/zshrc`)).toBe(false);
  });

  test("umbel's state stays open when it lies in the repository", () => {
    const inside = writeRules(facts({ stateDir: '/tmp/repo/.umbel' }));
    expect(mayWrite(inside, '/tmp/repo/.umbel/sessions/a/events/stop')).toBe(true);
    expect(mayWrite(inside, '/tmp/repo/a')).toBe(false);
  });
});

describe('confineScript', () => {
  test('a system with no tool for it has no script', () => {
    expect(confineScript('win32', writeRules(facts()))).toBeUndefined();
  });

  test.each(['darwin', 'linux'])('%s: a path with a quote stays one argument', async (platform) => {
    const script = confineScript(platform, [{ path: `/a'b "c"`, writable: false }]) ?? '';
    // The shell itself says how it splits the script: exec becomes a print.
    const printed = script.replace(/^exec (\S+)/m, "printf '%s\\n'");
    const { stdout } = await execute(['/bin/sh', '-c', printed, 'sh', 'run', 'me']);
    const lines = stdout.trimEnd().split('\n');
    const path = platform === 'darwin' ? `(deny file-write* (subpath "/a'b \\"c\\""))` : `/a'b "c"`;
    expect(lines).toContain(path);
    expect(lines.slice(-2)).toEqual(['run', 'me']);
  });
});
