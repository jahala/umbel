import { parse as parseYaml } from 'yaml';
import type { Env } from './env.ts';
import { UmbelUsageError, WorkflowCycleError } from './errors.ts';
import { type WorkflowSpec, WorkflowSpecSchema, type WorkflowStep } from './types.ts';

// ---------------------------------------------------------------------------
// parseWorkflow
// ---------------------------------------------------------------------------

export function parseWorkflow(yamlText: string): WorkflowSpec {
  let raw: unknown;
  try {
    raw = parseYaml(yamlText);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new UmbelUsageError(`Invalid workflow YAML: ${msg}`);
  }
  const result = WorkflowSpecSchema.safeParse(raw);
  if (!result.success) {
    const why = result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new UmbelUsageError(`Invalid workflow: ${why}`);
  }
  return result.data;
}

// ---------------------------------------------------------------------------
// topoSort: the waves of steps that can run at the same time
// ---------------------------------------------------------------------------

// A step runs in the first wave after everything it needs.
export function topoSort(steps: readonly WorkflowStep[]): WorkflowStep[][] {
  const waves: WorkflowStep[][] = [];
  const done = new Set<string>();
  let waiting = [...steps];
  while (waiting.length > 0) {
    const wave = waiting.filter((step) => (step.needs ?? []).every((need) => done.has(need)));
    if (wave.length === 0) throw new WorkflowCycleError(waiting.map((step) => step.run));
    waves.push(wave);
    for (const step of wave) done.add(step.run);
    waiting = waiting.filter((step) => !wave.includes(step));
  }
  return waves;
}

// ---------------------------------------------------------------------------
// substitute: the {{ var }} in a prompt
// ---------------------------------------------------------------------------

// What each finished step captured, by step and then by output name.
export type StepOutputs = Record<string, Record<string, string>>;

const TEMPLATE_RE = /\{\{([^}]+)\}\}/g;

// A reference that names nothing is refused: a prompt with a hole in it would
// set a worker to the wrong task.
export function substitute(template: string, ctx: { env: Env; outputs: StepOutputs }): string {
  return template.replace(TEMPLATE_RE, (match, raw: string) => {
    const ref = raw.trim();
    const unresolved = (why: string): UmbelUsageError =>
      new UmbelUsageError(`Unresolved template: ${match} (${why})`);

    if (ref.startsWith('env.')) {
      const value = ctx.env[ref.slice('env.'.length)];
      if (value === undefined) throw unresolved(`${ref} is not set`);
      return value;
    }
    const [, step, key] = ref.match(/^steps\.([^.]+)\.outputs\.(.+)$/) ?? [];
    if (step === undefined || key === undefined) {
      throw unresolved('use env.NAME or steps.STEP.outputs.KEY');
    }
    const outputs = ctx.outputs[step];
    if (outputs === undefined) throw unresolved(`step '${step}' has not finished`);
    const value = outputs[key];
    if (value === undefined) throw unresolved(`step '${step}' has no output '${key}'`);
    return value;
  });
}
