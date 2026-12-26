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
  cwd: string;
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

  if (opts.resume !== undefined || (!anonymous && (await exists(name, env, deps)))) {
    await assertStartedAs(name, opts, env, deps);
  } else {
    const host = resolveHost(opts.host, await d.hostState.readHosts(env));
    await spawnOn(host, {
      name,
      cwd: opts.cwd,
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

// --read-only and --clean are promises about the worker that answers, and one
// started without them was never held to them.
async function assertStartedAs(
  name: string,
  wanted: Pick<PModeOpts, 'readOnly' | 'clean'>,
  env: Env,
  deps?: Partial<Deps>,
): Promise<void> {
  if (wanted.readOnly !== true && wanted.clean !== true) return;
  const verbs = await verbsFor(name, env, deps);
  const [entry] = await verbs.status({ name, env, deps });
  if (wanted.readOnly === true && typeof entry?.scratch !== 'string') {
    throw new UmbelUsageError(
      `Session ${name} is not read-only: it was started without --read-only. Use another name.`,
    );
  }
  if (wanted.clean === true && entry?.clean !== true) {
    throw new UmbelUsageError(
      `Session ${name} is not clean: it was started without --clean. Use another name.`,
    );
  }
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
