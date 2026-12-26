import type { Env } from '../../core/env.ts';
import { HostUnreachableError, SessionNotFoundError, UmbelUsageError } from '../../core/errors.ts';
import { type ExecHost, type Host, LOCAL_HOST } from '../../core/host.ts';
import { generateSessionName } from '../../core/session.ts';
import { type EnvValue, WorkerOptionsSchema } from '../../core/worker-options.ts';
import { type Deps, defaultDeps } from '../deps.ts';
import { type SpawnOpts, type SpawnResult, spawn } from '../spawn/spawn.ts';
import { call, SpawnAnswer } from './call.ts';

// A spawn waits for the worker's CLI to be ready on the host, which includes
// the startup dialogs and a model check, so it gets longer than other verbs.
const SPAWN_CALL_TIMEOUT_MS = 180_000;

// The host's umbel reads its binary override (UMBEL_CLAUDE_BIN) from the
// environment it inherits, as a local spawn does. The session's record is written
// before the host is asked: an answer that is lost leaves a worker running there,
// and this is all that knows of it.
export async function spawnOn(host: Host, opts: SpawnOpts): Promise<SpawnResult> {
  const d = { ...defaultDeps, ...opts.deps };
  const env = opts.env ?? {};
  if (opts.name !== undefined) await refuseTakenName(opts.name, host, env, d);
  if (host.kind === 'local') return await spawn(opts);
  const name = opts.name ?? generateSessionName('anon');
  const flags = [
    `--name=${name}`,
    `--cwd=${opts.cwd}`,
    ...optionFlags(opts),
    ...envFlags(opts.workerEnv, host),
  ];
  const known = await d.hostState.readRemote(name, env);
  await d.hostState.writeRemote(name, { host: host.name, session: name }, env);
  try {
    return await call<SpawnResult>(d, host, ['spawn', ...flags], SpawnAnswer, {
      timeoutMs: SPAWN_CALL_TIMEOUT_MS,
    });
  } catch (err) {
    if (err instanceof HostUnreachableError && err.asked) {
      throw new HostUnreachableError(
        host.name,
        `${err.detail}. The worker may be running there: see umbel status ${name}, and end it with umbel kill ${name}`,
      );
    }
    if (known === undefined) await d.hostState.removeRemote(name, env);
    throw err;
  }
}

// A name belongs to one host. A session directory here, or a record of a session
// on another host, takes the name everywhere. Whether a worker still has it on the
// host itself is the host's to say, as it is for a local spawn.
async function refuseTakenName(name: string, host: Host, env: Env, d: Deps): Promise<void> {
  const record = await d.hostState.readRemote(name, env);
  if (record !== undefined && (host.kind === 'local' || record.host !== host.name)) {
    throw new UmbelUsageError(`Session name ${name} is in use on host '${record.host}'.`);
  }
  if (host.kind === 'local') return;
  try {
    await d.fs.readMeta(name, env);
  } catch (err) {
    if (err instanceof SessionNotFoundError) return;
    throw err;
  }
  throw new UmbelUsageError(`Session name ${name} is in use on host '${LOCAL_HOST}'.`);
}

// Every option of the schema, so a host is never asked for less than the caller was
// promised. Each is spelled on the command line as it is in the schema.
function optionFlags(opts: SpawnOpts): string[] {
  const { env: _, host: __, ...options } = WorkerOptionsSchema.shape;
  return Object.keys(options).flatMap((key) => {
    const value = opts[key as keyof typeof options];
    if (value === undefined || value === false) return [];
    const flag = `--${key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`;
    return [value === true ? flag : `${flag}=${value}`];
  });
}

// The worker's variables travel to a host by name only: the host command's
// environment carries the value, and on the host it is resolved as a local
// spawn resolves it (umbel#93). A literal, or a reference under another name,
// could only travel on the host's command line, so it is refused.
function envFlags(workerEnv: Record<string, EnvValue> | undefined, host: ExecHost): string[] {
  return Object.entries(workerEnv ?? {}).flatMap(([key, value]) => {
    if (typeof value === 'string') {
      throw new UmbelUsageError(
        `--env ${key}=… cannot travel to host '${host.name}' without putting its value on a ` +
          `command line. Export ${key} and pass --env ${key}; the host reads it by name.`,
      );
    }
    if (value.fromEnv !== key) {
      throw new UmbelUsageError(
        `env ${key} from ${value.fromEnv} cannot travel to host '${host.name}': a host reads a ` +
          `variable by its own name. Export ${key} and pass it by name.`,
      );
    }
    return [`--env=${key}`];
  });
}
