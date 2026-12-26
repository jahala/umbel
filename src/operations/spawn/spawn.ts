import type { Claim } from '../../adapters/state/claims.ts';
import type { Env } from '../../core/env.ts';
import {
  ProviderNotSignedInError,
  SessionNotCreatedError,
  UmbelUsageError,
} from '../../core/errors.ts';
import type { AgentProvider } from '../../core/providers/types.ts';
import { generateSessionName, isValidSessionName, type Session } from '../../core/session.ts';
import { envExports } from '../../core/worker-env.ts';
import { readDeathCause } from '../death-record.ts';
import { type Deps, defaultDeps } from '../deps.ts';
import { retryWhileStoreBusy } from '../provider-command.ts';
import { planWorker, type SpawnOpts, type WorkerPlan } from './plan.ts';
import { type SignInScreen, watchStartup } from './startup.ts';

export type { SpawnOpts } from './plan.ts';

export interface SpawnResult {
  session: Session;
}

// A fake CLI for a provider with no ready screen has nothing to say it is up.
const FAKE_WARM_UP_MS = 800;

// Starts a worker and returns once it is there to talk to. Everything that can
// be refused is refused before anything is created, and a start that fails takes
// back all it made.
export async function spawn(opts: SpawnOpts): Promise<SpawnResult> {
  const d = { ...defaultDeps, ...opts.deps };
  const env = opts.env ?? {};
  const name = opts.name ?? generateSessionName('anon');
  if (!isValidSessionName(name)) throw new UmbelUsageError(`Invalid session name: ${name}`);
  // Held until the worker is up: finding a name free and taking it are two
  // steps, and a second spawn between them would take this one's worker down.
  const claim = await d.claims.takeClaim('spawning', name, env);
  if (claim === undefined) throw new UmbelUsageError(`Session ${name} is already starting.`);
  try {
    const plan = await planWorker(name, opts, d, env);
    await refuseRunning(d, name, env);
    try {
      await retryWhileStoreBusy(plan.provider, () =>
        startWorker(plan, claim, opts.bin !== undefined, d, env),
      );
    } catch (err) {
      await unwind(plan, claim, d, env);
      throw err;
    }
    return { session: plan.session };
  } finally {
    await claim.release();
  }
}

// A running worker keeps its name: a spawn that went on would fail on the
// duplicate and then take the running one down as its own remains.
async function refuseRunning(d: Deps, name: string, env: Env): Promise<void> {
  const pane = await d.tmux.paneState(name, env);
  if (pane.exists && !pane.dead) {
    throw new UmbelUsageError(
      `Session ${name} is running. Pick another name, or end it first with umbel kill ${name}.`,
    );
  }
}

async function startWorker(
  plan: WorkerPlan,
  claim: Claim,
  fake: boolean,
  d: Deps,
  env: Env,
): Promise<void> {
  const { session, provider, transcript, confined } = plan;
  const { name, cwd } = session;
  await checkWanted(name, claim);
  // The remains of an earlier worker of this name, or of the try before.
  await d.tmux.killSession(name, env);
  await d.fs.createSession(name, env);
  // Before the worker: a spawn that is killed from here on leaves one that
  // `ls` shows and `kill` finds (umbel#205).
  await d.fs.writeMeta(name, session, env);
  if (transcript !== undefined) await d.fs.recordTranscriptPath(name, transcript, env);
  if (confined !== undefined) await d.confine.install(d.fs.sessionDir(name, env), confined);
  await d.launchFiles.write(plan.files);
  await checkWanted(name, claim);
  const envBuffer = { name: plan.envBuffer, content: envExports(plan.workerEnv) };
  await d.tmux.newSession({ name, cwd, cmd: plan.cmd, envBuffer }, env);

  const signIn = await started(d, name, provider, fake, env);
  if (signIn !== undefined) {
    throw new ProviderNotSignedInError(provider.name, signIn.line, signIn.cause);
  }
  await checkWanted(name, claim);
  await assertStarted(d, name, env);
}

// A kill takes the claim away, with or without a worker to end yet.
async function checkWanted(name: string, claim: Claim): Promise<void> {
  if (await claim.held()) return;
  throw new UmbelUsageError(`Session ${name} was ended while it was starting.`);
}

// Takes back what a start that failed has made.
async function unwind(plan: WorkerPlan, claim: Claim, d: Deps, env: Env): Promise<void> {
  const { name, createdAt } = plan.session;
  // It holds the worker's environment until the wrapper has read it.
  await d.tmux.deleteBuffer(plan.envBuffer, env);
  // After a kill the name can belong to the next worker already.
  const owner = await d.fs.readMeta(name, env).catch(() => undefined);
  if (owner !== undefined && owner.createdAt !== createdAt) return;
  const ended = await d.tmux.killSession(name, env).then(
    () => true,
    () => false,
  );
  // A worker that would not end stays on the list, where a kill can find it. One
  // that was killed keeps the record its kill left.
  if (ended && (await claim.held())) await d.fs.rmSession(name, env).catch(() => undefined);
}

// Fakes go through the same watch, since each prints its provider's ready line.
async function started(
  d: Deps,
  name: string,
  provider: AgentProvider,
  fake: boolean,
  env: Env,
): Promise<SignInScreen | undefined> {
  if (fake && provider.readyMatch === undefined) {
    await Bun.sleep(FAKE_WARM_UP_MS);
    return undefined;
  }
  return await watchStartup(d, name, provider, env);
}

// `tmux new-session -d` exits 0 once the server accepts the command, which does
// not prove a session exists: a server that fails to survive detachment leaves
// none (umbel#54). And remain-on-exit keeps the session of a worker that refused
// to start (a bad flag), so the pane is what is read.
async function assertStarted(d: Deps, name: string, env: Env): Promise<void> {
  const pane = await d.tmux.paneState(name, env);
  if (pane.exists && !pane.dead) return;
  if (!pane.dead) throw new SessionNotCreatedError(name);
  const { exitCode } = await readDeathCause(d, name, pane, env);
  const printed = await d.tmux.lastWords(name, env).catch(() => '');
  throw new SessionNotCreatedError(name, { exitCode, printed });
}
