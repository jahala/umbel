import { createHash, randomBytes } from 'node:crypto';
import type { Env } from '../core/env.ts';
import { TmuxError } from '../core/errors.ts';
import { type Executed, execute, NoAnswerError } from './exec.ts';
import { stateDir } from './fs-state.ts';
import { endGroup, groupsBelow } from './procs.ts';

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

const PREFIX = 'umbel-';

function prefixed(name: string): string {
  return `${PREFIX}${name}`;
}

// The tmux target for a worker's session, matched exactly. A bare `-t name`
// falls back to a session whose name starts with it when none is called
// exactly that, so a lookup of a gone `ds-1` read, typed into or killed
// `ds-10` (umbel#154). `=` makes tmux match the whole name; the colon makes it
// a pane target too, which capture-pane, send-keys and display need.
function target(name: string): string {
  return `=${PREFIX}${name}:`;
}

// Every worker lives on a private tmux socket, never the default one.
//
// The default socket is shared with the user's own sessions and every other
// agent on the machine, so anything that reaps that server — a stray
// `tmux kill-server`, a user tidying up, another agent's cleanup — takes the
// whole fleet with it. Silently: a vanished session leaves no pane and no log,
// and looks exactly like a worker that died on its own.
//
// The name is derived from the state root, so a worker set is visible only to
// umbel invocations sharing that root. That makes isolation structural rather
// than careful — tests run against a temp UMBEL_STATE and therefore cannot see,
// let alone reap, a real worker. UMBEL_TMUX_SOCKET overrides it for callers that
// deliberately want several roots on one socket.
export function socketFor(env: Env = {}): string {
  const override = env.UMBEL_TMUX_SOCKET ?? process.env.UMBEL_TMUX_SOCKET;
  if (override !== undefined && override !== '') return override;
  const digest = createHash('sha256').update(stateDir(env)).digest('hex').slice(0, 12);
  return `umbel-${digest}`;
}

// Every tmux invocation in this file goes through here or carries -L itself.
// A bare `tmux` call would silently land on the default socket and undo the
// isolation above.
function tmuxArgs(args: string[], env: Env = {}): string[] {
  return ['-L', socketFor(env), ...args];
}

// The tmux client's environment. The server a client starts keeps that
// client's environment as its global environment and hands it to every pane,
// so a client given the caller's whole environment would pass the caller's
// keys to every later worker and hold them in the server for its lifetime
// (umbel#93). tmux itself needs only these: where it runs, its socket dir,
// locale (tmux decides UTF-8 from it) and the terminal for attach.
const CLIENT_ENV_NAMES = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'LANG',
  'LANGUAGE',
  'TMPDIR',
  'TMUX_TMPDIR',
  'TERM',
  'COLORTERM',
];

export function tmuxClientEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && (CLIENT_ENV_NAMES.includes(k) || k.startsWith('LC_'))) out[k] = v;
  }
  return out;
}

// A tmux command answers in milliseconds. Past this it is not slow, it is not
// answering, and every deadline umbel keeps is evaluated between such calls
// (umbel#98). The client is ended and the caller told, rather than held.
export const TMUX_CALL_TIMEOUT_MS = 5_000;

// A server ends with its last session. A client that reaches it on the way out
// is told so and its command is lost, along with everything the server held.
const SERVER_EXITED_RE = /server exited|lost server/i;

// Every tmux client umbel starts runs through here, bounded.
async function runTmux(args: string[], env: Env, input?: string): Promise<Executed> {
  try {
    return await execute(['tmux', ...tmuxArgs(args, env)], {
      env: tmuxClientEnv(),
      timeoutMs: TMUX_CALL_TIMEOUT_MS,
      input,
    });
  } catch (err) {
    if (!(err instanceof NoAnswerError)) throw err;
    throw new TmuxError(
      args[0] ?? 'tmux',
      `tmux did not answer within ${TMUX_CALL_TIMEOUT_MS / 1000}s`,
    );
  }
}

// tmux reads an argument that ends in `;` as the end of its command, and `\\;`
// as the character.
const literal = (text: string): string => (text.endsWith(';') ? `${text.slice(0, -1)}\\;` : text);

async function tmux(
  args: string[],
  env: Env = {},
  input?: string,
): Promise<{ stdout: string; stderr: string }> {
  let { stdout, stderr, code } = await runTmux(args, env, input);
  // Sent again it meets a new server or none, never the state it was meant for.
  if (code !== 0 && SERVER_EXITED_RE.test(stderr)) {
    ({ stdout, stderr, code } = await runTmux(args, env, input));
  }
  if (code !== 0) {
    throw new TmuxError(args[0] ?? 'tmux', stderr.trim());
  }
  return { stdout, stderr };
}

// tmux names the target it could not resolve, and the name depends on the
// command: kill-session says session, list-panes says window even when asked
// for a session. A socket with no server behind it, or none at all before the
// first worker of a state root, reports connecting rather than finding, and a
// server on its way out has no current target. All of them mean the same thing
// here: the worker is not there. A socket that refuses umbel does not mean that,
// and a prune that took it so would delete the records of live workers.
const NO_TARGET_RE =
  /can't find session|can't find window|no current (?:session|target)|session not found|no server running|error connecting to .*\((?:No such file or directory|Connection refused|File name too long)\)/i;

const isNoTarget = (err: unknown): boolean =>
  err instanceof TmuxError && NO_TARGET_RE.test(err.stderr);

// ---------------------------------------------------------------------------
// Exported types
// ---------------------------------------------------------------------------

export interface SpawnSessionOpts {
  name: string;
  cwd: string;
  cmd: string[];
  // The worker's environment, as the launch wrapper reads it, handed over in a
  // named tmux buffer. Absent for a session that runs no launch wrapper.
  envBuffer?: { name: string; content: string };
}

// ---------------------------------------------------------------------------
// newSession
// ---------------------------------------------------------------------------

export async function newSession(opts: SpawnSessionOpts, env: Env = {}): Promise<void> {
  const session = prefixed(opts.name);
  // The environment goes in by stdin to a buffer the pane's launch wrapper reads
  // and deletes, never as `-e K=V`: those flags sit on the client's argv, and on
  // the server's for its whole life when this client starts it (umbel#93). The
  // buffer is loaded in this invocation, ahead of new-session, so it is there
  // before the pane runs even when this client is the one starting the server.
  //
  // remain-on-exit keeps the pane after the worker's process exits, so its last
  // screen and its exit status survive the death (jahala/umbel#73).
  //
  // Set in the SAME tmux invocation as new-session, and BEFORE it: a second
  // invocation loses the race against a worker that dies at once — the pane is
  // reaped, and with it the session, before the option lands. Ahead of the
  // command rather than chained after it because a `;` argument is what
  // separates tmux commands, so a worker whose argv contained one would have
  // the rest of it parsed as tmux commands. Server-global, which on umbel's
  // private socket means every worker and nothing else.
  const handover =
    opts.envBuffer === undefined ? [] : ['load-buffer', '-b', opts.envBuffer.name, '-', ';'];
  await tmux(
    [
      ...handover,
      'set-option',
      '-g',
      'remain-on-exit',
      'on',
      ';',
      'new-session',
      '-d',
      '-s',
      session,
      '-c',
      literal(opts.cwd),
      '--',
      ...opts.cmd.map(literal),
    ],
    env,
    opts.envBuffer?.content,
  );
}

// Best-effort removal of a buffer newSession loaded, for a spawn that unwinds
// before its worker could read and delete it.
export async function deleteBuffer(name: string, env: Env = {}): Promise<void> {
  await tmux(['delete-buffer', '-b', name], env).catch(() => undefined);
}

// ---------------------------------------------------------------------------
// attach: a person's terminal on the worker's pane
// ---------------------------------------------------------------------------

// On the worker's own socket, like every other call. Not bounded: the client
// lives for as long as the person stays attached.
export async function attach(name: string, env: Env = {}): Promise<number> {
  const proc = Bun.spawn(['tmux', ...tmuxArgs(['attach', '-t', target(name)], env)], {
    stdin: 'inherit',
    stdout: 'inherit',
    stderr: 'inherit',
    env: tmuxClientEnv(),
  });
  return await proc.exited;
}

// ---------------------------------------------------------------------------
// paneState — liveness, from the worker's pane rather than its session
// ---------------------------------------------------------------------------
//
// With remain-on-exit the session outlives the worker, so `has-session` reports
// a corpse as alive. The pane knows better: `#{pane_dead}` is 1 once the process
// has exited and `#{pane_dead_status}` holds the status it exited with. A pane
// killed by a signal is dead with no status at all — `#{pane_dead_signal}` names
// the signal instead — so exitCode is optional and never parsed from nothing.
//
// Read through list-panes, not display-message: display-message answers for an
// unknown target with an empty string and exit 0 (tmux 3.6), which would report
// a session that never existed as alive.

export interface PaneState {
  exists: boolean;
  dead: boolean;
  exitCode?: number;
  // The signal that killed the process, as tmux names it ('term', 'kill').
  signal?: string;
  // The pane's own process (the launch wrapper), when the pane is alive. Its
  // children are the worker CLI and whatever the CLI left running (#106).
  pid?: number;
}

const PANE_FORMAT = '#{pane_dead} #{pane_dead_status} #{pane_dead_signal} #{pane_pid}';

function parsePane(fields: string): PaneState {
  const [deadFlag, status = '', signal = '', pidText = ''] = fields.split(' ');
  const dead = deadFlag === '1';
  const exitCode = Number.parseInt(status, 10);
  const pid = Number.parseInt(pidText, 10);
  return {
    exists: true,
    dead,
    exitCode: dead && Number.isInteger(exitCode) ? exitCode : undefined,
    signal: dead && signal !== '' ? signal : undefined,
    pid: !dead && Number.isInteger(pid) ? pid : undefined,
  };
}

export const NO_PANE: PaneState = { exists: false, dead: false };

// The worker is the session's first pane. `-s` lists every window's panes in
// order, where without it tmux answers for the CURRENT window only: a worker has
// tmux in its own environment and can open a window of its own, whose live pane
// would report the dead worker as running.
export async function paneState(name: string, env: Env = {}): Promise<PaneState> {
  try {
    const { stdout } = await tmux(['list-panes', '-s', '-t', target(name), '-F', PANE_FORMAT], env);
    return parsePane(stdout.split('\n')[0] ?? '');
  } catch (err) {
    if (isNoTarget(err)) return NO_PANE;
    throw err;
  }
}

// Every worker's pane from one tmux call, by session name. A session that is
// not in the map has no pane.
export async function paneStates(env: Env = {}): Promise<Map<string, PaneState>> {
  const states = new Map<string, PaneState>();
  let stdout: string;
  try {
    ({ stdout } = await tmux(['list-panes', '-a', '-F', `#{session_name} ${PANE_FORMAT}`], env));
  } catch (err) {
    if (isNoTarget(err)) return states;
    throw err;
  }
  for (const line of stdout.split('\n')) {
    const space = line.indexOf(' ');
    const session = line.slice(0, space);
    if (!session.startsWith(PREFIX)) continue;
    const name = session.slice(PREFIX.length);
    // The first line of a session is its first pane, the worker's.
    if (!states.has(name)) states.set(name, parsePane(line.slice(space + 1)));
  }
  return states;
}

// ---------------------------------------------------------------------------
// killSession — idempotent (swallows "no such session" errors)
// ---------------------------------------------------------------------------

// tmux only hangs up on what runs in the session, and forgets it. gemini 0.46.0
// lives on after that, on no list and with nobody to stop it, so the worker's
// process group is seen to its end. A pane's process leads its own group, and a
// command the CLI put in the background leads another, which tmux never reaches.
// Those are looked up first, while the worker still ties them together.
export async function killSession(name: string, env: Env = {}): Promise<void> {
  const session = ['-t', target(name)];
  const { pid } = await paneState(name, env);
  const commands = pid === undefined ? [] : await groupsBelow(pid);
  let pane: PaneState;
  try {
    const { stdout } = await tmux(
      ['list-panes', '-s', ...session, '-F', PANE_FORMAT, ';', 'kill-session', ...session],
      env,
    );
    pane = parsePane(stdout.split('\n')[0] ?? '');
  } catch (err) {
    if (isNoTarget(err)) return;
    throw err;
  }
  // Another worker since the look, whose commands these are not.
  const groups = pane.pid === pid ? commands : [];
  await Promise.all([...(pane.pid === undefined ? [] : [pane.pid]), ...groups].map(endGroup));
}

// ---------------------------------------------------------------------------
// sendText: a prompt, then the Enter that submits it
// ---------------------------------------------------------------------------
//
// The text goes in by stdin to a buffer that is pasted into the pane, never as an
// argument, which every process on the machine can read. A long or many-lined one
// is marked as a paste, so a TUI takes it whole; a short one arrives as typing.

export interface SendTextOpts {
  // Milliseconds to wait between delivering the text and the submitting Enter.
  // Some provider TUIs (Codex) drop an Enter that arrives too soon after a
  // paste. Default 0 (Claude submits fine immediately).
  submitDelayMs?: number;
}

export async function sendText(
  name: string,
  text: string,
  opts?: SendTextOpts,
  env: Env = {},
): Promise<void> {
  const paneTarget = target(name);
  const bracketed = text.includes('\n') || text.length > 1000 ? ['-p'] : [];
  const buffer = `umbel-buf-${randomBytes(6).toString('hex')}`;
  await tmux(['load-buffer', '-b', buffer, '-'], env, text);
  await tmux(['paste-buffer', ...bracketed, '-d', '-b', buffer, '-t', paneTarget], env);
  // Let the TUI ingest the text before the submitting Enter (see SendTextOpts).
  const delay = opts?.submitDelayMs ?? 0;
  if (delay > 0) {
    await Bun.sleep(delay);
  }
  // Send Enter to submit
  await tmux(['send-keys', '-t', paneTarget, 'Enter'], env);
}

// ---------------------------------------------------------------------------
// sendKeys — send named tmux keys (Enter, Down, Escape, …) without auto-Enter
// ---------------------------------------------------------------------------
//
// Unlike sendText (which sends literal text + a submitting Enter), this sends
// raw tmux key tokens in order. Used for dismissing startup dialogs where the
// keystroke is a navigation/confirm key, not text. Each token is a tmux
// key-name as understood by `send-keys` (e.g. 'Enter', 'Down', 'Up', 'Escape').

export async function sendKeys(
  name: string,
  keys: readonly string[],
  env: Env = {},
): Promise<void> {
  if (keys.length === 0) return;
  const paneTarget = target(name);
  await tmux(['send-keys', '-t', paneTarget, ...keys], env);
}

// ---------------------------------------------------------------------------
// capturePane — last N lines (default 100)
// ---------------------------------------------------------------------------

export async function capturePane(name: string, lines = 100, env: Env = {}): Promise<string> {
  const paneTarget = target(name);
  const { stdout } = await tmux(['capture-pane', '-p', '-t', paneTarget, '-S', `-${lines}`], env);
  return stdout;
}

const LAST_WORDS_LINES = 12;

// What a worker that ended had printed, for an error that quotes it. The lines
// come back as the program wrote them, not cut at the width of the pane, and
// without tmux's own notice that the pane is dead.
export async function lastWords(name: string, env: Env = {}): Promise<string> {
  const { stdout } = await tmux(['capture-pane', '-p', '-J', '-t', target(name), '-S', '-'], env);
  return stdout
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line !== '' && !line.startsWith('Pane is dead'))
    .slice(-LAST_WORDS_LINES)
    .join('\n');
}
