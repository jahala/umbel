// The difference between two texts, in the shape `diff -u` prints. '' when they are
// the same. PURE.

export interface UnifiedDiffOpts {
  contextLines?: number; // default: 3
  aLabel?: string; // default: 'a'
  bLabel?: string; // default: 'b'
}

interface Line {
  mark: ' ' | '-' | '+';
  text: string;
}

export function unifiedDiff(a: string, b: string, opts: UnifiedDiffOpts = {}): string {
  if (a === b) return '';
  const { contextLines = 3, aLabel = 'a', bLabel = 'b' } = opts;
  const lines = editScript(linesOf(a), linesOf(b));
  return [`--- a/${aLabel}`, `+++ b/${bLabel}`, ...hunks(lines, contextLines)].join('\n');
}

const linesOf = (text: string): string[] => (text === '' ? [] : text.split('\n'));

// Every line of both texts in reading order, the removed ones before the added ones.
function editScript(a: readonly string[], b: readonly string[]): Line[] {
  const script: Line[] = [];
  let [i, j] = [0, 0];
  for (const [nextA, nextB] of [...commonLines(a, b), [a.length, b.length] as const]) {
    for (const text of a.slice(i, nextA)) script.push({ mark: '-', text });
    for (const text of b.slice(j, nextB)) script.push({ mark: '+', text });
    const same = a[nextA];
    if (same !== undefined) script.push({ mark: ' ', text: same });
    [i, j] = [nextA + 1, nextB + 1];
  }
  return script;
}

// One pair of positions in a chain of lines both texts have, in order.
interface Match {
  a: number;
  b: number;
  before: Match | undefined;
}

// The longest run of lines both texts have in the same order, by Hunt and Szymanski's
// method: `ends[n]` is the chain of n + 1 matches that ends earliest in b. Only lines
// that are equal cost anything, so two texts with nothing in common are the cheap case.
function commonLines(a: readonly string[], b: readonly string[]): Array<readonly [number, number]> {
  const places = new Map<string, number[]>();
  // Last place first, so two matches of one line of a never join the same chain.
  for (let j = b.length - 1; j >= 0; j--) {
    const text = b[j] ?? '';
    const known = places.get(text);
    if (known === undefined) places.set(text, [j]);
    else known.push(j);
  }
  const ends: Match[] = [];
  for (const [i, text] of a.entries()) {
    for (const j of places.get(text) ?? []) {
      const n = firstEndingAtOrAfter(ends, j);
      if (ends[n]?.b !== j) ends[n] = { a: i, b: j, before: ends[n - 1] };
    }
  }
  const chain: Array<readonly [number, number]> = [];
  for (let at = ends.at(-1); at !== undefined; at = at.before) chain.push([at.a, at.b]);
  return chain.reverse();
}

function firstEndingAtOrAfter(ends: readonly Match[], j: number): number {
  let [low, high] = [0, ends.length];
  while (low < high) {
    const middle = (low + high) >> 1;
    if ((ends[middle]?.b ?? j) < j) low = middle + 1;
    else high = middle;
  }
  return low;
}

// The changed lines, each with `context` unchanged ones around it. Changes whose
// context touches share a hunk.
function hunks(script: readonly Line[], context: number): string[] {
  const shown = new Set<number>();
  for (const [at, line] of script.entries()) {
    if (line.mark === ' ') continue;
    for (let near = at - context; near <= at + context; near++) shown.add(near);
  }
  const out: string[] = [];
  let [aLine, bLine] = [0, 0];
  for (let at = 0; at < script.length; ) {
    const from = at;
    while (at < script.length && shown.has(at)) at++;
    const hunk = script.slice(from, at);
    const inA = hunk.filter((line) => line.mark !== '+').length;
    const inB = hunk.filter((line) => line.mark !== '-').length;
    if (hunk.length > 0) {
      out.push(`@@ -${range(aLine, inA)} +${range(bLine, inB)} @@`);
      out.push(...hunk.map((line) => line.mark + line.text));
    }
    [aLine, bLine] = [aLine + inA, bLine + inB];
    // The line that ended the hunk is unchanged, so it is in both.
    if (at < script.length) [at, aLine, bLine] = [at + 1, aLine + 1, bLine + 1];
  }
  return out;
}

// Lines count from 1, and an empty range starts at 0, as git and GNU diff write it.
const range = (before: number, length: number): string =>
  `${length === 0 ? 0 : before + 1},${length}`;
