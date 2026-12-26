// Reading JSON written by other programs. Every reader is total: a value of the
// wrong shape reads as absent, so a parser walks a record without a guard at
// each step and never throws on a format that changed.

export type Json = Readonly<Record<string, unknown>>;

const EMPTY: Json = {};

export function isObject(value: unknown): value is Json {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// An object, or an empty one, so `obj(obj(entry.message).usage)` needs no guard.
export function obj(value: unknown): Json {
  return isObject(value) ? value : EMPTY;
}

export function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

// A written-out time, in ms.
export function timeOf(value: unknown): number | undefined {
  return num(Date.parse(str(value) ?? ''));
}

// The objects of an array; none when the value is not an array.
export function objects(value: unknown): readonly Json[] {
  return Array.isArray(value) ? value.filter(isObject) : [];
}

export function parseObject(text: string): Json | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    return isObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

// The objects of a JSONL text, one per line. A half-written or foreign line is
// skipped.
export function jsonLines(content: string): Json[] {
  return content
    .split('\n')
    .map(parseObject)
    .filter((line) => line !== undefined);
}

// The same, newest first, parsing a line only when it is asked for: a transcript
// can run to megabytes and most questions are answered by its end.
export function* newestLines(content: string): Generator<Json> {
  let end = content.length;
  while (end > 0) {
    const start = content.lastIndexOf('\n', end - 1) + 1;
    const line = parseObject(content.slice(start, end));
    if (line !== undefined) yield line;
    end = start - 1;
  }
}
