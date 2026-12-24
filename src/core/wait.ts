import { z } from 'zod';
import { parseDuration } from './duration.ts';

// ---------------------------------------------------------------------------
// WaitCondition: what a wait on one worker is waiting for
// ---------------------------------------------------------------------------
//
// One format for the code and for a workflow's YAML:
//   stop                       the worker's turn ended
//   { file: PATH }             the file exists
//   { pattern: REGEX }         the pane shows it
//   { timeout: 10m }           this long has passed
//   { any: [...] }             one of them holds
//   { all: [...] }             every one of them holds

export type WaitCondition =
  | 'stop'
  | { file: string }
  | { pattern: string }
  | { timeout: number }
  | { any: WaitCondition[] }
  | { all: WaitCondition[] };

function isRegex(text: string): boolean {
  try {
    new RegExp(text);
    return true;
  } catch {
    return false;
  }
}

export const PatternSchema = z
  .string()
  .min(1)
  .refine(isRegex, { error: ({ input }) => `'${input}' is not a valid regular expression` });

const DurationSchema = z.string().transform((text, ctx) => {
  try {
    return parseDuration(text);
  } catch (err) {
    ctx.addIssue({ code: 'custom', message: err instanceof Error ? err.message : String(err) });
    return z.NEVER;
  }
});

const FORMS = 'stop, {file: PATH}, {pattern: REGEX}, {timeout: 10m}, {any: [...]} or {all: [...]}';

// Why a condition is refused. When it has the shape of one form, that form's own
// complaint says more than the list of forms does.
function refusal({ errors = [] }: { errors?: z.core.$ZodIssue[][] }): string {
  const near = errors.find(
    ([issue, ...more]) =>
      more.length === 0 && (issue?.path.length !== 0 || issue.code === 'unrecognized_keys'),
  );
  return near?.[0]?.message ?? `a wait condition is ${FORMS}`;
}

const ConditionsSchema = z
  .array(z.lazy(() => WaitConditionSchema))
  .min(1, 'at least 1 condition is needed');

export const WaitConditionSchema: z.ZodType<WaitCondition> = z.lazy(() =>
  z.union(
    [
      z.literal('stop'),
      z.object({ file: z.string().min(1) }).strict(),
      z.object({ pattern: PatternSchema }).strict(),
      z.object({ timeout: DurationSchema }).strict(),
      z.object({ any: ConditionsSchema }).strict(),
      z.object({ all: ConditionsSchema }).strict(),
    ],
    { error: refusal },
  ),
);

// ---------------------------------------------------------------------------
// Evaluation: pure, over what the operations layer has read
// ---------------------------------------------------------------------------

export interface WaitFacts {
  // The worker stopped after the wait's baseline.
  stopped: boolean;
  existing: ReadonlySet<string>;
  pane: string;
  elapsedMs: number;
}

export type ConditionReason = 'stop' | 'file' | 'pattern' | 'timeout';

// PURE. The condition that holds, or undefined while none does. When a timeout
// and something else hold at once, the something else is named: the worker got
// there.
export function metBy(condition: WaitCondition, facts: WaitFacts): ConditionReason | undefined {
  if (condition === 'stop') return facts.stopped ? 'stop' : undefined;
  if ('file' in condition) return facts.existing.has(condition.file) ? 'file' : undefined;
  if ('pattern' in condition) {
    return new RegExp(condition.pattern).test(facts.pane) ? 'pattern' : undefined;
  }
  if ('timeout' in condition) return facts.elapsedMs >= condition.timeout ? 'timeout' : undefined;
  const children = 'any' in condition ? condition.any : condition.all;
  const met = children.map((child) => metBy(child, facts));
  if ('all' in condition && met.includes(undefined)) return undefined;
  return met.find((reason) => reason !== undefined && reason !== 'timeout') ?? met.find(Boolean);
}

// PURE. The files a condition names, and whether it reads the pane.
export function readsOf(condition: WaitCondition): { files: string[]; pane: boolean } {
  if (condition === 'stop' || 'timeout' in condition) return { files: [], pane: false };
  if ('file' in condition) return { files: [condition.file], pane: false };
  if ('pattern' in condition) return { files: [], pane: true };
  const children = ('any' in condition ? condition.any : condition.all).map(readsOf);
  return { files: children.flatMap((c) => c.files), pane: children.some((c) => c.pane) };
}

// PURE. The time after which the condition holds whatever else happens: a
// timeout on its own or inside `any`. Inside `all` a timeout only asks for time
// to have passed alongside the rest, so it sets no deadline.
export function deadlineOf(condition: WaitCondition): number | undefined {
  if (condition === 'stop') return undefined;
  if ('timeout' in condition) return condition.timeout;
  if (!('any' in condition)) return undefined;
  const deadlines = condition.any.map(deadlineOf).filter((ms) => ms !== undefined);
  return deadlines.length === 0 ? undefined : Math.min(...deadlines);
}

// PURE. The condition with every path in it rewritten.
export function mapPaths(condition: WaitCondition, to: (path: string) => string): WaitCondition {
  if (condition === 'stop') return condition;
  if ('file' in condition) return { file: to(condition.file) };
  if ('any' in condition) return { any: condition.any.map((c) => mapPaths(c, to)) };
  if ('all' in condition) return { all: condition.all.map((c) => mapPaths(c, to)) };
  return condition;
}
