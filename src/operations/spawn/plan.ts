import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Env } from '../../core/env.ts';
import {
  AllowedToolsUnsupportedError,
  UmbelUsageError,
  UnattendedUnsupportedError,
} from '../../core/errors.ts';
import { getProvider } from '../../core/providers/registry.ts';
import type { AgentProvider, ProviderLaunchSpec } from '../../core/providers/types.ts';
import { redact } from '../../core/redact.ts';
import { type Session, SessionSchema } from '../../core/session.ts';
import { composeWorkerEnv, resolveEnvRefs } from '../../core/worker-env.ts';
import type { EnvValue, WorkerOptions } from '../../core/worker-options.ts';
import type { Deps } from '../deps.ts';
import { runProviderCommand } from '../provider-command.ts';
import { checkModel } from './check-model.ts';
import { readOnlyScript } from './confine.ts';

export interface SpawnOpts extends Omit<WorkerOptions, 'env' | 'host'> {
  name?: string;
  cwd: string;
  anonymous?: boolean;
  // The binary to run in place of the provider's own; tests pass a fake CLI.
  bin?: string;
  env?: Env;
  // The caller's --env: literals, or {fromEnv} references resolved here. Never
  // written to meta.json.
  workerEnv?: Record<string, EnvValue>;
  deps?: Partial<Deps>;
}

// A worker as it will be started.
export interface WorkerPlan {
  provider: AgentProvider;
  session: Session;
  // The pane's command: the launch wrapper, around whatever else runs the CLI.
  cmd: string[];
  // The tmux buffer the launch wrapper reads the worker's environment from.
  envBuffer: string;
  workerEnv: Record<string, string>;
  // The files the provider wants written before it starts.
  files: ProviderLaunchSpec['files'];
  // The script that holds a read-only worker to its scratch directory.
  confined: string | undefined;
  // Where umbel records the output of a worker whose CLI keeps no transcript.
  transcript: string | undefined;
}

// A download over a slow line, or the minute opencode waits for a lock that another
// run of it left.
const SETTLE_TIMEOUT_MS = 120_000;

// Decides everything about a worker, and refuses what can be refused, before anything
// of it exists.
export async function planWorker(
  name: string,
  opts: SpawnOpts,
  d: Deps,
  env: Env,
): Promise<WorkerPlan> {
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

  const { model, allowedTools, permissionMode, unattended, clean } = opts;
  const asked = { model, allowedTools, permissionMode, unattended, clean };

  const hooks = await d.hooks.ensureGlobalHooks(env);
  const stateRoot = d.fs.stateDir(env);
  const launch = provider.buildLaunch({
    ...asked,
    cwd,
    realCwd,
    hooks,
    stateDir: stateRoot,
    userCodexHome: env.CODEX_HOME ?? process.env.CODEX_HOME ?? join(homedir(), '.codex'),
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
  await readyProvider(d, provider, { bin, model, cwd, env: workerEnv }, env);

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
    ...asked,
    name,
    cwd,
    provider: provider.name,
    bin: opts.bin,
    anonymous: opts.anonymous ?? opts.name === undefined,
    createdAt: Date.now(),
    repo,
    baseHead,
    baseUrl: workerEnv.ANTHROPIC_BASE_URL ? redact(workerEnv.ANTHROPIC_BASE_URL) : null,
    scratch,
    turnStartEvent: provider.turnStartEvent,
  });
  return {
    provider,
    session,
    cmd,
    envBuffer,
    workerEnv,
    files: launch.files,
    confined,
    transcript,
  };
}

// What a provider needs in place before its CLI can start. The plugin goes in first.
// An `opencode models` that ran before it would keep a lock behind, and the next
// start would wait a minute for that. With the plugin there, checking the model
// settles it too.
async function readyProvider(
  d: Deps,
  provider: AgentProvider,
  run: { bin: string; model: string | undefined; cwd: string; env: Record<string, string> },
  env: Env,
): Promise<void> {
  const { bin, model, ...at } = run;
  const plugin = provider.globalPlugin;
  const isNew = plugin !== undefined && (await d.hooks.installGlobalPlugin(plugin, env));
  if (model !== undefined) {
    await checkModel(d, provider, { bin, model, ...at });
  } else if (isNew) {
    // Without it the worker starts all the same, only slowly.
    await runProviderCommand(d, provider, plugin.settle(bin), {
      ...at,
      timeoutMs: SETTLE_TIMEOUT_MS,
    }).catch(() => undefined);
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
