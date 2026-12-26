import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Claim } from '../adapters/claims.ts';
import type { Env } from '../core/env.ts';
import { resolveEnvRefs } from '../core/env.ts';
import {
  AllowedToolsUnsupportedError,
  ProviderNotSignedInError,
  SessionNotCreatedError,
  UmbelUsageError,
  UnattendedUnsupportedError,
} from '../core/errors.ts';
import { generateSessionName, isValidSessionName } from '../core/id.ts';
import { getProvider } from '../core/providers/registry.ts';
import type { AgentProvider } from '../core/providers/types.ts';
import { redact } from '../core/redact.ts';
import type { EnvValue, Session } from '../core/types.ts';
import { SessionSchema } from '../core/types.ts';
import { composeWorkerEnv, envExports } from '../core/worker-env.ts';
import { checkModel } from './check-model.ts';
import { readOnlyScript } from './confine.ts';
import { readDeathCause } from './death-record.ts';
import type { Deps } from './deps.ts';
import { defaultDeps } from './deps.ts';
import { retryWhileStoreBusy, runProviderCommand } from './provider-command.ts';
import { type SignInScreen, watchStartup } from './startup.ts';

export interface SpawnOpts {
  name?: string;
  cwd: string;
  model?: string;
  provider?: string;
  allowedTools?: string;
  permissionMode?: string;
  unattended?: boolean;
  // Refuse the worker's writes, but for its scratch directory (umbel#92).
  readOnly?: boolean;
  // Load none of the person's own instructions, memory and tools (umbel#210).
  clean?: boolean;
  anonymous?: boolean;
  // The binary to run in place of the provider's own; tests pass a fake CLI.
  bin?: string;
  env?: Env;
  // The caller's --env: literals, or {fromEnv} references resolved here. Never
  // written to meta.json.
  workerEnv?: Record<string, EnvValue>;
  deps?: Partial<Deps>;
}

export interface SpawnResult {
  session: Session;
}

// A fake CLI for a provider with no ready screen has nothing to say it is up.
const FAKE_WARM_UP_MS = 800;
// A download over a slow line, or the minute opencode waits for a lock that another
// run of it left.
const SETTLE_TIMEOUT_MS = 120_000;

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
    return await start(name, opts, claim, d, env);
  } finally {
    await claim.release();
  }
}

async function start(
  name: string,
  opts: SpawnOpts,
  claim: Claim,
  d: Deps,
  env: Env,
): Promise<SpawnResult> {
  const provider = getProvider(opts.provider ?? 'claude');
  checkLaunchOptions(provider, opts);
  const explicit = resolveEnvRefs(opts.workerEnv ?? {}, process.env);

  // A worker in a directory that is not there would start somewhere else
  // without saying so. The resolved path is the one a CLI keys its directory
  // trust on (codex: /private/tmp/x, never /tmp/x).
  const cwd = resolve(opts.cwd);
  const realCwd = await d.fs.realPath(cwd);
  if (realCwd === undefined) throw new UmbelUsageError(`--cwd ${opts.cwd} does not exist`);
  // Read before the worker runs: a listing tells conductors' sessions apart by
  // the repository, and measures the worker's commits against this HEAD
  // (umbel#65, umbel#153).
  const [repo, baseHead] = await Promise.all([d.git.repoRoot(realCwd), d.git.headCommit(realCwd)]);

  const hooks = await d.hooks.ensureGlobalHooks(env);
  const stateRoot = d.fs.stateDir(env);
  const launch = provider.buildLaunch({
    cwd,
    realCwd,
    hooks,
    stateDir: stateRoot,
    userCodexHome: env.CODEX_HOME ?? process.env.CODEX_HOME ?? join(homedir(), '.codex'),
    model: opts.model,
    allowedTools: opts.allowedTools,
    permissionMode: opts.permissionMode,
    unattended: opts.unattended,
    clean: opts.clean,
  });
  const bin = opts.bin ?? launch.bin;
  const sessionDir = d.fs.sessionDir(name, env);
  const scratch = opts.readOnly === true ? d.confine.scratchDir(sessionDir) : null;
  const composed = composeWorkerEnv({
    caller: process.env,
    inherit: provider.inheritEnv ?? [],
    umbel: env,
    explicit,
    launch: { ...launch.env, ...(scratch !== null ? { UMBEL_SCRATCH: scratch } : {}) },
    stateRoot,
    session: name,
  });
  const workerEnv = provider.reconcileEnv?.(composed) ?? composed;
  const confined =
    scratch === null
      ? undefined
      : await readOnlyScript(d, {
          realCwd,
          env: workerEnv,
          home: homedir(),
          stateDir: stateRoot,
        });

  // The plugin goes in first. An `opencode models` that ran before it would keep a
  // lock behind, and the next start would wait a minute for that. With the plugin
  // there, checking the model settles it too.
  const plugin = provider.globalPlugin;
  const isNew = plugin !== undefined && (await d.hooks.installGlobalPlugin(plugin, env));
  if (opts.model !== undefined) {
    await checkModel(d, provider, { bin, model: opts.model, cwd, env: workerEnv });
  } else if (isNew) {
    // Without it the worker starts all the same, only slowly.
    await runProviderCommand(d, provider, plugin.settle(bin), {
      cwd,
      env: workerEnv,
      timeoutMs: SETTLE_TIMEOUT_MS,
    }).catch(() => undefined);
  }

  // The launch wrapper takes the worker's environment from this buffer and
  // records how the worker ends. A worker that speaks a line protocol runs in
  // the stream wrapper too, which keeps its output as the transcript.
  const envBuffer = `umbel-env-${name}`;
  const transcript = provider.stream && join(sessionDir, 'transcript.jsonl');
  const cmd = [
    hooks.launchScriptPath,
    envBuffer,
    ...(provider.stream !== undefined && transcript !== undefined
      ? [hooks.streamScriptPath, transcript, provider.stream.turnEndPrefix, hooks.stopScriptPath]
      : []),
    ...(confined !== undefined ? [d.confine.scriptPath(sessionDir)] : []),
    bin,
    ...launch.args,
  ];

  const session = SessionSchema.parse({
    name,
    cwd,
    model: opts.model,
    provider: provider.name,
    allowedTools: opts.allowedTools,
    permissionMode: opts.permissionMode,
    unattended: opts.unattended,
    anonymous: opts.anonymous ?? opts.name === undefined,
    createdAt: Date.now(),
    repo,
    baseHead,
    baseUrl: workerEnv.ANTHROPIC_BASE_URL ? redact(workerEnv.ANTHROPIC_BASE_URL) : null,
    scratch,
    clean: opts.clean,
    turnStartEvent: provider.turnStartEvent,
  });
  await refuseRunning(d, name, env);

  // A kill takes the claim away, with or without a worker to end yet.
  const checkWanted = async (): Promise<void> => {
    if (await claim.held()) return;
    throw new UmbelUsageError(`Session ${name} was ended while it was starting.`);
  };

  const unwind = async (): Promise<void> => {
    // It holds the worker's environment until the wrapper has read it.
    await d.tmux.deleteBuffer(envBuffer, env);
    // After a kill the name can belong to the next worker already.
    const owner = await d.fs.readMeta(name, env).catch(() => undefined);
    if (owner !== undefined && owner.createdAt !== session.createdAt) return;
    const ended = await d.tmux.killSession(name, env).then(
      () => true,
      () => false,
    );
    // A worker that would not end stays on the list, where a kill can find it. One
    // that was killed keeps the record its kill left.
    if (ended && (await claim.held())) await d.fs.rmSession(name, env).catch(() => undefined);
  };

  const startWorker = async (): Promise<void> => {
    await checkWanted();
    // The remains of an earlier worker of this name, or of the try before.
    await d.tmux.killSession(name, env);
    await d.fs.createSession(name, env);
    // Before the worker: a spawn that is killed from here on leaves one that
    // `ls` shows and `kill` finds (umbel#205).
    await d.fs.writeMeta(name, session, env);
    if (transcript !== undefined) await d.fs.recordTranscriptPath(name, transcript, env);
    if (confined !== undefined) await d.confine.install(sessionDir, confined);
    await d.launchFiles.write(launch.files);
    await checkWanted();
    await d.tmux.newSession(
      {
        name,
        cwd,
        cmd,
        envBuffer: { name: envBuffer, content: envExports(workerEnv) },
      },
      env,
    );

    const signIn = await started(d, name, provider, opts.bin !== undefined, env);
    if (signIn !== undefined) {
      throw new ProviderNotSignedInError(provider.name, signIn.line, signIn.cause);
    }
    await checkWanted();
    await assertStarted(d, name, env);
  };

  try {
    await retryWhileStoreBusy(provider, startWorker);
    return { session };
  } catch (err) {
    await unwind();
    throw err;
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

// An option the provider would ignore is refused, so nobody believes it is in
// force. So is an unattended worker whose CLI cannot run without prompting: it
// would wedge on one hours later.
function checkLaunchOptions(provider: AgentProvider, opts: SpawnOpts): void {
  if (opts.allowedTools !== undefined && !provider.supportsAllowedTools) {
    throw new AllowedToolsUnsupportedError(provider.name);
  }
  const { permissionModes } = provider;
  if (
    opts.permissionMode !== undefined &&
    permissionModes !== 'any' &&
    !permissionModes.includes(opts.permissionMode)
  ) {
    throw new UmbelUsageError(
      permissionModes.length === 0
        ? `--permission-mode is not supported by provider '${provider.name}'. Use --unattended to run without prompts.`
        : `${provider.name} supports --permission-mode ${permissionModes.join(', ')}; got '${opts.permissionMode}'`,
    );
  }
  if (opts.unattended === true && !provider.supportsUnattended) {
    throw new UnattendedUnsupportedError(provider.name);
  }
  if (opts.clean === true && !provider.supportsClean) {
    throw new UmbelUsageError(
      `--clean is not supported by provider '${provider.name}'. Only 'claude' supports it.`,
    );
  }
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
