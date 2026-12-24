import { z } from 'zod';
import { UmbelUsageError } from '../core/errors.ts';
import type { EnvValue } from '../core/types.ts';
import { flagSpelling, type VerbFlagHelp, type VerbHelp } from './verb-help.ts';

// ---------------------------------------------------------------------------
// argv: a verb's command line, read by the grammar in its help page
// ---------------------------------------------------------------------------
//
// PURE. A flag the page does not list is refused, and so is a word that fills no
// positional. Ignoring one runs the verb without what was asked of it: `kill w
// --dryrun` killed w (umbel#181).

export interface Parsed<T> {
  args: T;
  // The CLI's own switches that were given: --json, --force.
  switches: ReadonlySet<string>;
}

export function parseVerb<S extends z.ZodObject>(
  verb: string,
  help: VerbHelp,
  schema: S,
  argv: readonly string[],
): Parsed<z.infer<S>> {
  const { fields, switches, words } = readFlags(verb, help, argv);
  for (const [field, value] of fillPositionals(verb, help, words)) {
    if (fields.has(field)) continue;
    fields.set(field, value);
  }
  const input: Record<string, unknown> = {};
  for (const [field, value] of fields) {
    input[field] = typed(schema.shape[field], value, () => `${verb}: ${nameOf(field, help)}`);
  }
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new UmbelUsageError(explain(verb, help, input, parsed.error));
  return { args: parsed.data, switches };
}

type FieldValue = string | true | string[];

// A flag is `--name` or `-x`, with or without `=value`. Anything else that opens
// with a dash is text: a prompt may start with a bullet or a minus sign.
const FLAG = /^(--[A-Za-z][\w-]*|-[A-Za-z])(?:=([\s\S]*))?$/;

function readFlags(
  verb: string,
  help: VerbHelp,
  argv: readonly string[],
): { fields: Map<string, FieldValue>; switches: Set<string>; words: string[] } {
  const rows = new Map<string, VerbFlagHelp>(
    help.flags.flatMap((row) =>
      [flagSpelling(row), ...(row.also ?? [])].map((spelling) => [spelling, row] as const),
    ),
  );
  const fields = new Map<string, FieldValue>();
  const switches = new Set<string>();
  const words: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i] ?? '';
    if (token === '--') {
      words.push(...argv.slice(i + 1));
      break;
    }
    const [, spelling, inline] = token.match(FLAG) ?? [];
    if (spelling === undefined) {
      words.push(token);
      continue;
    }
    const row = rows.get(spelling);
    if (row === undefined) {
      throw new UmbelUsageError(`${verb}: unknown flag ${spelling}. See umbel ${verb} --help.`);
    }
    const key = row.field ?? flagSpelling(row).replace(/^--/, '');
    if (row.arg === undefined) {
      if (inline !== undefined) throw new UmbelUsageError(`${verb}: ${spelling} takes no value`);
      if (row.field === undefined) switches.add(key);
      else fields.set(key, true);
      continue;
    }
    if (row.arg.endsWith('...')) {
      fields.set(key, argv.slice(i + 1));
      break;
    }
    // The next word is the value whatever it looks like, unless it is one of
    // this verb's own flags: `--repo --json` has forgotten its path.
    const next = argv[i + 1];
    const value = inline ?? (next !== undefined && !rows.has(next) ? next : undefined);
    if (value === undefined || value === '') {
      throw new UmbelUsageError(`${verb}: ${spelling} needs a value: ${spelling} ${row.arg}`);
    }
    if (inline === undefined) i++;
    const earlier = fields.get(key);
    if (row.repeat === true) fields.set(key, [...(Array.isArray(earlier) ? earlier : []), value]);
    else fields.set(key, value);
  }
  return { fields, switches, words };
}

function fillPositionals(
  verb: string,
  help: VerbHelp,
  words: readonly string[],
): Array<[string, FieldValue]> {
  const filled: Array<[string, FieldValue]> = [];
  let at = 0;
  for (const { token, field } of help.positionals) {
    if (/\.\.\.\]?$/.test(token)) {
      filled.push([field, words.slice(at)]);
      return filled;
    }
    const word = words[at];
    if (word === undefined) break;
    filled.push([field, word]);
    at++;
  }
  const extra = words[at];
  if (extra !== undefined) {
    throw new UmbelUsageError(`${verb}: unexpected '${extra}'. Usage: ${help.usage}`);
  }
  return filled;
}

// The text of a flag as the type its field holds.
function typed(
  schema: z.core.$ZodType | undefined,
  value: FieldValue,
  name: () => string,
): unknown {
  let inner = schema;
  while (inner instanceof z.ZodOptional || inner instanceof z.ZodDefault) {
    inner = inner.unwrap();
  }
  if (inner instanceof z.ZodRecord && Array.isArray(value)) return parseEnvFlags(value);
  if (!(inner instanceof z.ZodNumber) || typeof value !== 'string') return value;
  const number = Number(value);
  if (value.trim() === '' || !Number.isFinite(number)) {
    throw new UmbelUsageError(`${name()} takes a number, got '${value}'`);
  }
  return number;
}

function nameOf(field: string, help: VerbHelp): string {
  const flag = help.flags.find((row) => row.field === field);
  const positional = help.positionals.some((row) => row.field === field);
  return positional || flag === undefined ? `<${field}>` : flagSpelling(flag);
}

function explain(
  verb: string,
  help: VerbHelp,
  input: Record<string, unknown>,
  error: z.ZodError,
): string {
  return error.issues
    .map((issue) => {
      const field = String(issue.path[0] ?? '');
      const name = nameOf(field, help);
      if (field !== '' && input[field] === undefined) return `${verb}: ${name} is required`;
      const got = issue.code === 'invalid_value' ? `, got '${input[field]}'` : '';
      return `${verb}: ${name}: ${issue.message}${got}`;
    })
    .join('\n');
}

// `KEY=VALUE` sets a literal; a bare `KEY` passes KEY through from umbel's own
// environment as a {fromEnv} reference, so a secret never has to sit on the
// spawn's argv (umbel#93). An unset KEY fails where the reference is resolved.
export function parseEnvFlags(entries: readonly string[]): Record<string, EnvValue> {
  const out: Record<string, EnvValue> = {};
  for (const entry of entries) {
    const eq = entry.indexOf('=');
    if (eq === 0 || entry === '') {
      throw new UmbelUsageError(`Invalid --env '${entry}'. Use --env KEY=VALUE or --env KEY.`);
    }
    if (eq < 0) out[entry] = { fromEnv: entry };
    else out[entry.slice(0, eq)] = entry.slice(eq + 1);
  }
  return out;
}
