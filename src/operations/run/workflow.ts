import { dirname, join, resolve } from 'node:path';
import type { Env } from '../../core/env.ts';
import { UmbelUsageError } from '../../core/errors.ts';
import { LOCAL_HOST, resolveHost } from '../../core/host.ts';
import { redact } from '../../core/redact.ts';
import { generateSessionName } from '../../core/session.ts';
import { mapPaths } from '../../core/wait.ts';
import type { WorkflowRun, WorkflowSpec, WorkflowStep } from '../../core/workflow.ts';
import { parseWorkflow, type StepOutputs, substitute, topoSort } from '../../core/workflow.ts';
import type { Deps } from '../deps.ts';
import { defaultDeps } from '../deps.ts';
import { killEverywhere } from '../hosts/fleet.ts';
import { spawnOn } from '../hosts/spawn.ts';
import { verbsFor } from '../hosts/verbs.ts';
import { runTurn } from './turn.ts';

export interface RunWorkflowOpts {
  file: string;
  env?: Env;
  bin?: string;
  signal?: AbortSignal;
  deps?: Partial<Deps>;
}

export interface WorkflowRunResult {
  runId: string;
  status: 'completed' | 'failed';
  failedStep?: { worker: string; error: Error };
  outputs: StepOutputs;
}

interface Run {
  spec: WorkflowSpec;
  // Relative paths in the file are read from the directory it is in, so it runs
  // the same from anywhere.
  baseDir: string;
  id: string;
  outputs: StepOutputs;
  env: Env;
  d: Deps;
  opts: RunWorkflowOpts;
}

// Runs a workflow file: each wave of steps whose needs are met runs at once, and
// the first step to fail stops the rest.
export async function runWorkflow(opts: RunWorkflowOpts): Promise<WorkflowRunResult> {
  const env = opts.env ?? {};
  const d = { ...defaultDeps, ...opts.deps };
  const yaml = await d.fs.readTextFile(opts.file).catch(() => undefined);
  if (yaml === undefined) throw new UmbelUsageError(`run: cannot read ${opts.file}`);
  const spec = parseWorkflow(yaml);
  const waves = topoSort(spec.steps);

  const runId = generateSessionName('wf');
  const run: Run = {
    spec,
    baseDir: dirname(resolve(opts.file)),
    id: runId,
    outputs: {},
    env,
    d,
    opts,
  };

  const record = async (status: WorkflowRun['status']): Promise<void> =>
    await d.fs.writeRun({ runId, status, pid: process.pid }, env);
  await record('running');
  await d.fs.writeRunFile(runId, 'workflow.yaml', redact(yaml), env);

  for (const wave of waves) {
    const failedStep = await runWave(wave, run);
    if (failedStep !== undefined) {
      await record('failed');
      return { runId, status: 'failed', failedStep, outputs: run.outputs };
    }
  }
  await record('completed');
  return { runId, status: 'completed', outputs: run.outputs };
}

// The step that failed first, once every other step of the wave has wound down.
async function runWave(
  wave: readonly WorkflowStep[],
  run: Run,
): Promise<WorkflowRunResult['failedStep']> {
  const stop = new AbortController();
  const { signal } = run.opts;
  const forward = (): void => stop.abort();
  if (signal?.aborted === true) forward();
  signal?.addEventListener('abort', forward, { signal: stop.signal });
  let failed: WorkflowRunResult['failedStep'];
  await Promise.all(
    wave.map(async (step) => {
      try {
        await runStep(step, run, stop.signal);
      } catch (err) {
        failed ??= {
          worker: step.run,
          error: err instanceof Error ? err : new Error(String(err)),
        };
        stop.abort();
      }
    }),
  );
  stop.abort();
  return failed;
}

// A step is a fresh worker for one turn. The worker goes with the step; after a
// failure its record stays, since that is what says why.
async function runStep(step: WorkflowStep, run: Run, signal: AbortSignal): Promise<void> {
  const { spec, baseDir, outputs, env, d, opts } = run;
  const { deps } = opts;
  const worker = spec.workers[step.run];
  if (worker === undefined) throw new UmbelUsageError(`no worker named '${step.run}'`);
  const host = resolveHost(worker.host, await d.hostState.readHosts(env));
  const wanted = Object.entries(step.outputs ?? {});
  // A file output is read on this machine, so a worker on a host could write it
  // where the read never looks.
  const fileOutput = wanted.find(([, from]) => from.startsWith('file:'))?.[1];
  if (host.kind !== 'local' && fileOutput !== undefined) {
    throw new UmbelUsageError(
      `Step '${step.run}' runs on host '${host.name}': output '${fileOutput}' would be read ` +
        `on ${LOCAL_HOST}. Use assistant_last_message.`,
    );
  }
  const prompt = substitute(step.prompt, { env: process.env, outputs });
  const name = generateSessionName(step.run.slice(0, 8));

  let done = false;
  try {
    await spawnOn(host, {
      ...worker,
      name,
      cwd: host.kind === 'local' ? resolve(baseDir, worker.cwd) : worker.cwd,
      workerEnv: worker.env,
      anonymous: true,
      env,
      bin: opts.bin,
      deps,
    });
    const verbs = await verbsFor(name, env, deps);
    const condition =
      host.kind === 'local' && step.wait !== undefined
        ? mapPaths(step.wait, (path) => resolve(baseDir, path))
        : step.wait;
    await runTurn(verbs, { name, prompt, condition, signal, env, deps });

    const captured: Record<string, string> = {};
    let answer: string | undefined;
    for (const [key, from] of wanted) {
      if (from.startsWith('file:')) {
        const path = resolve(baseDir, from.slice('file:'.length));
        const text = await d.fs.readTextFile(path);
        if (text === undefined) throw new Error(`Its output ${key} is not there: ${path}`);
        captured[key] = text;
      } else {
        answer ??= (await verbs.read({ name, env, deps })).text;
        captured[key] = answer;
      }
    }
    outputs[step.run] = captured;
    // The steps after this one still get the text as it is, from memory.
    for (const [key, text] of Object.entries(captured)) {
      await d.fs.writeRunFile(run.id, join('outputs', step.run, key), redact(text), env);
    }
    done = true;
  } finally {
    await killEverywhere({ names: [name], purge: done, env, deps }).catch(() => undefined);
  }
}
