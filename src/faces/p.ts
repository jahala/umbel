import { resolve } from 'node:path';
import type { Env } from '../core/env.ts';
import { SessionNotFoundError, UmbelUsageError } from '../core/errors.ts';
import { LOCAL_HOST, resolveHost } from '../core/host.ts';
import { generateSessionName } from '../core/id.ts';
import type { EnvValue } from '../core/types.ts';
import type { Deps } from '../operations/deps.ts';
import { defaultDeps } from '../operations/deps.ts';
import { killEverywhere, spawnOn, verbsFor } from '../operations/remote.ts';
import { runTurn } from '../operations/run-turn.ts';

export interface PModeOpts {
  prompt: string;
  // Continue this session, or start it when it does not exist yet.
  name?: string;
  // Continue this session, which must exist.
  resume?: string;
  // Where a new session starts. Default: the current directory.
  cwd?: string;
  provider?: string;
  model?: string;
  allowedTools?: string;
  permissionMode?: string;
  unattended?: boolean;
  readOnly?: boolean;
  clean?: boolean;
  workerEnv?: Record<string, EnvValue>;
  host?: string;
  timeoutMs?: number;
  env?: Env;
  bin?: string;
  signal?: AbortSignal;
  deps?: Partial<Deps>;
}

export interface PModeResult {
  text: string;
  sessionName: string;
}

// `umbel -p`: one prompt in, the answer out. A session the caller named stays
// for the next call. One it did not name is killed, and removed once it has
// answered; after a failure its record stays, since that is all that says why.
export async function runP(opts: PModeOpts): Promise<PModeResult> {
  const env = opts.env ?? {};
  const { deps } = opts;
  const d = { ...defaultDeps, ...deps };
  const wanted = opts.resume ?? opts.name;
  const name = wanted ?? generateSessionName('anon');
  const anonymous = wanted === undefined;
  if (opts.resume !== undefined && opts.name !== undefined) {
    throw new UmbelUsageError('-p: --name and --resume both name the session. Give one of them.');
  }

  if (opts.resume !== undefined || (!anonymous && (await exists(name, env, deps)))) {
    await assertStartedAs(name, opts, env, deps);
  } else {
    const host = resolveHost(opts.host, await d.hostState.readHosts(env));
    await spawnOn(host, {
      name,
      cwd: opts.cwd ?? process.cwd(),
      anonymous,
      env,
      provider: opts.provider,
      model: opts.model,
      allowedTools: opts.allowedTools,
      permissionMode: opts.permissionMode,
      unattended: opts.unattended,
      readOnly: opts.readOnly,
      clean: opts.clean,
      workerEnv: opts.workerEnv,
      bin: opts.bin,
      deps,
    });
  }

  let answered = false;
  try {
    const verbs = await verbsFor(name, env, deps);
    const { prompt, timeoutMs, signal } = opts;
    await runTurn(verbs, { name, prompt, timeoutMs, signal, env, deps });
    const { text } = await verbs.read({ name, env, deps });
    answered = true;
    return { text, sessionName: name };
  } finally {
    if (anonymous) {
      await killEverywhere({ names: [name], purge: answered, env, deps }).catch(() => undefined);
    }
  }
}

// A session that exists answers as it was started. A caller that asks for another
// provider, directory or promise is told so: the answer would look like the one it
// asked for. Its variables cannot be compared, since their values are never kept.
async function assertStartedAs(
  name: string,
  wanted: PModeOpts,
  env: Env,
  deps?: Partial<Deps>,
): Promise<void> {
  const verbs = await verbsFor(name, env, deps);
  const [entry] = await verbs.status({ name, env, deps });
  if (entry === undefined) throw new SessionNotFoundError(name);
  const refuse = (how: string): never => {
    throw new UmbelUsageError(
      `Session ${name} was started ${how}. Use another name, or end it first with umbel kill ${name}.`,
    );
  };
  const values = [
    ['--host', wanted.host, verbs.host],
    ['--provider', wanted.provider, entry.provider],
    ['--model', wanted.model, entry.model],
    ['--cwd', wanted.cwd === undefined ? undefined : resolve(wanted.cwd), entry.cwd],
    ['--allowed-tools', wanted.allowedTools, entry.allowedTools],
    ['--permission-mode', wanted.permissionMode, entry.permissionMode],
  ] as const;
  for (const [flag, asked, had] of values) {
    if (asked === undefined || asked === had) continue;
    refuse(had === undefined ? `without ${flag}` : `with ${flag} ${had}, not ${asked}`);
  }
  const promises = [
    ['--unattended', wanted.unattended, entry.unattended],
    ['--read-only', wanted.readOnly, entry.scratch !== null],
    ['--clean', wanted.clean, entry.clean],
  ] as const;
  for (const [flag, asked, had] of promises) if (asked && !had) refuse(`without ${flag}`);
}

async function exists(name: string, env: Env, deps?: Partial<Deps>): Promise<boolean> {
  if ((await verbsFor(name, env, deps)).host !== LOCAL_HOST) return true;
  try {
    await { ...defaultDeps, ...deps }.fs.readMeta(name, env);
    return true;
  } catch (err) {
    if (err instanceof SessionNotFoundError) return false;
    throw err;
  }
}
