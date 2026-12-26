// ---------------------------------------------------------------------------
// redact: a worker's text without the secrets in it (umbel#82)
// ---------------------------------------------------------------------------
//
// A worker that reads a .env file or prints a token puts it in its output, and
// umbel writes some of that output down. Everything it writes goes through here
// first. PURE.
//
// umbel's own implementation of jahala/plotplot contracts/redaction.md, held to
// the contract's table by test/unit/redact.test.ts. Six kinds of evidence each
// name the spans they see; a span any of them names is replaced. A digest, a
// UUID, a path or a sentence about passwords must come through unchanged, so a
// pattern is never widened without a row in that table.

const REDACTED = '[REDACTED]';

interface Span {
  start: number;
  end: number;
}

// Known formats. Where a pattern has a group, the group alone is the secret.
const FORMATS = [
  // A JSON web token.
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/dg,
  /\bauthorization[ \t]*[:=][ \t]*(?:basic|bearer|token)[ \t]+([A-Za-z0-9._~+/-]{8,}=*)/dgi,
  // A private key, to the end of the text when its last line is missing.
  /-{5}BEGIN [A-Z0-9 ]{0,40}PRIVATE[ ]KEY(?: BLOCK)?-{5}[\s\S]*?(?:-{5}END [A-Z0-9 ]{0,40}PRIVATE[ ]KEY(?: BLOCK)?-{5}|$(?![\s\S]))/dg,
];

// Keys that providers start with a name of their own. The group is the tail, at
// least as long as the provider's shortest key.
const PREFIXES = [
  /\bsk-([A-Za-z0-9_-]{20,})/dg,
  /\b[rs]k_(?:live|test)_([A-Za-z0-9]{20,})/dg,
  /\b(?:gh[pousr]_|github_pat_)([A-Za-z0-9_]{30,})/dg,
  /\bxox[abeoprs]-([A-Za-z0-9-]{10,})/dg,
  /\bnpm_([A-Za-z0-9]{30,})/dg,
  /\bAIza([A-Za-z0-9_-]{30,})/dg,
  /\bSG\.([A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,})/dg,
  /\bsb_secret_([A-Za-z0-9_-]{20,})/dg,
  /\b(?:AKIA|ASIA)([A-Z0-9]{16})\b/dg,
];

// The password in `scheme://user:password@host`. The length limit on the scheme
// keeps a long run of dotted text from being read again from every dot.
const URI = /\b[A-Za-z][A-Za-z0-9+.-]{0,63}:\/\/[^\s:/?#@]+:([^\s/?#@]+)@/dg;

// The password field of a connection string. A semicolon must stand on one side
// of it, or it is a lone assignment.
const CONNECTION =
  /(^|;)[ \t]*(?:password|pwd)[ \t]*=[ \t]*('(?:[^'\r\n]|'')*'|"(?:[^"\r\n]|"")*"|\{(?:[^}\r\n]|\}\})*\}|[^;\r\n]*?)[ \t]*(;|\r?$)/dgim;
const JDBC = /\bjdbc:[a-z0-9]+:\S{0,1000}?[?&;]password=([^&;\s]+)/dgi;

// A name and its value: in JSON, in an assignment, and as a whole `name: value`
// line. A colon inside a sentence is prose.
const JSON_FIELD = /"([A-Za-z_][A-Za-z0-9_.-]*)"[ \t]*:[ \t]*"((?:[^"\\\r\n]|\\.)*)"/dg;
const ASSIGNMENT =
  /(?:^|[^A-Za-z0-9_.-])([A-Za-z_][A-Za-z0-9_.-]*)[ \t]*=[ \t]*("(?:[^"\\\r\n]|\\.)*"|'[^'\r\n]*'|[^=\s"'`;&,][^\s"'`;&,]*)/dgm;
const COLON_LINE =
  /^[ \t]*(?:-[ \t]+)?([A-Za-z_][A-Za-z0-9_.-]*)[ \t]*:[ \t]+("(?:[^"\\\r\n]|\\.)*"|'[^'\r\n]*'|[^\s"'#]+)[ \t]*(?:#.*?)?\r?$/dgm;

const CREDENTIAL_WORDS: ReadonlySet<string> = new Set([
  'password',
  'passwd',
  'pass',
  'pwd',
  'secret',
  'token',
  'auth',
  'apikey',
]);

// Bits per character. A random token of 32 characters or more measures 4.6 to
// 5.2; a hex digest cannot pass 4.0, and names and paths stay under it.
const ENTROPY_THRESHOLD = 4.2;
const LONG_TOKEN = /[A-Za-z0-9+/_-]{32,}={0,2}/dg;
const DIGEST = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const INTEGRITY = /^sha(?:1|256|384|512)-/;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

export function redact(text: string): string {
  return replaced(text, secretsIn(text));
}

// A value as JSON holds it. Each string is judged by itself, so what comes out
// is JSON whatever was taken from it, and a string also by the name of its field.
export function redactJson(value: unknown): unknown {
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map(redactJson);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([name, field]) => [
      redact(name),
      typeof field === 'string' && namesACredential(name) && !isPlaceholder(field)
        ? REDACTED
        : redactJson(field),
    ]),
  );
}

// How far short of the widest line a line may stop and still be one the screen
// broke: a CLI wraps inside its own margin.
const WRAP_MARGIN = 8;

// A screen breaks a long key across lines, and neither half need look like one.
// So it is judged a second time with those breaks, and the borders beside them,
// taken out.
export function redactScreen(screen: string): string {
  const lines = screen.split('\n');
  const width = Math.max(...lines.map((line) => line.trimEnd().length));
  let joined = '';
  const at: number[] = [];
  let lineStart = 0;
  let broken = false;
  for (const line of lines) {
    const from = broken ? (line.match(/^[\s│┃|]*/)?.[0].length ?? 0) : 0;
    broken = line.trimEnd().length >= width - WRAP_MARGIN;
    const kept = broken ? line.replace(/[\s│┃|]+$/, '') : `${line}\n`;
    for (let i = from; i < kept.length; i++) {
      joined += kept[i];
      at.push(lineStart + i);
    }
    lineStart += line.length + 1;
  }
  const across = secretsIn(joined).map(({ start, end }) => ({
    start: at[start] ?? 0,
    end: (at[end - 1] ?? 0) + 1,
  }));
  return replaced(screen, [...secretsIn(screen), ...across]);
}

function secretsIn(text: string): Span[] {
  const read = (span: Span): string => text.slice(span.start, span.end);
  return [
    ...FORMATS.flatMap((pattern) => found(text, pattern).map(([whole, secret]) => secret ?? whole)),
    ...PREFIXES.flatMap((pattern) => found(text, pattern))
      // `sk-learn-the-basics` is a name: a real tail has a digit or a capital.
      .filter(([, tail]) => tail !== undefined && /[0-9A-Z]/.test(read(tail)))
      .map(([whole]) => whole),
    ...[
      ...groups(text, URI, 1),
      ...found(text, CONNECTION)
        .filter(([, before, , after]) => [before, after].some((s) => s && read(s) === ';'))
        .flatMap(([, , value]) => value ?? []),
      ...groups(text, JDBC, 1),
    ].filter((span) => !isPlaceholder(read(span))),
    ...namedValues(text),
    ...found(text, LONG_TOKEN)
      .map(([whole]) => whole)
      .filter((span) => looksRandom(read(span))),
  ];
}

// Every match of a pattern: the whole of it, then its groups.
type Match = [Span, ...(Span | undefined)[]];

function found(text: string, pattern: RegExp): Match[] {
  return Array.from(text.matchAll(pattern), (match) => {
    const spans = (match.indices ?? []).map((pair) => pair && { start: pair[0], end: pair[1] });
    return spans as Match;
  });
}

const groups = (text: string, pattern: RegExp, group: number): Span[] =>
  found(text, pattern).flatMap((match) => match[group] ?? []);

// In JSON and YAML the quotes belong to the document, so they stay. In a shell
// assignment they belong to the word, so they go with it.
function namedValues(text: string): Span[] {
  return [JSON_FIELD, ASSIGNMENT, COLON_LINE].flatMap((pattern) =>
    found(text, pattern).flatMap(([, name, value]) => {
      if (name === undefined || value === undefined) return [];
      const quoted = pattern !== JSON_FIELD && /^["']/.test(text.slice(value.start, value.end));
      const inside = quoted ? { start: value.start + 1, end: value.end - 1 } : value;
      if (isPlaceholder(text.slice(inside.start, inside.end))) return [];
      if (!namesACredential(text.slice(name.start, name.end))) return [];
      return pattern === COLON_LINE ? inside : value;
    }),
  );
}

// Empty, already redacted, or a reference to where the secret is kept.
function isPlaceholder(value: string): boolean {
  return value === '' || value.includes(REDACTED) || /^(?:\$|\{fromEnv:|\{\{)/.test(value);
}

// By its last word: DB_PASSWORD, client_secret, _authToken and api_key do, and
// PASSWORD_MIN_LENGTH does not.
function namesACredential(name: string): boolean {
  const words = name
    .split(/[^A-Za-z0-9]+|(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/)
    .filter((word) => word !== '')
    .map((word) => word.toLowerCase());
  const last = words.at(-1) ?? '';
  return CREDENTIAL_WORDS.has(last) || (last === 'key' && words.at(-2) === 'api');
}

function looksRandom(token: string): boolean {
  return (
    !DIGEST.test(token) &&
    !UUID.test(token) &&
    !INTEGRITY.test(token) &&
    kindsOfCharacter(token) >= 2 &&
    !isMadeOfWords(token) &&
    entropy(token) > ENTROPY_THRESHOLD
  );
}

const kindsOfCharacter = (token: string): number =>
  [/[a-z]/, /[A-Z]/, /[0-9]/].filter((kind) => kind.test(token)).length;

// A long path with a date in it is varied enough to read as random, and each of
// its parts is one word or one number.
const isMadeOfWords = (token: string): boolean =>
  token.split(/[/_+=-]/).every((part) => kindsOfCharacter(part) <= 1 || /^[A-Z][a-z]*$/.test(part));

function entropy(token: string): number {
  const counts = new Map<string, number>();
  for (const c of token) counts.set(c, (counts.get(c) ?? 0) + 1);
  return [...counts.values()].reduce((bits, count) => {
    const p = count / token.length;
    return bits - p * Math.log2(p);
  }, 0);
}

// Spans that overlap are replaced once, together.
function replaced(text: string, spans: readonly Span[]): string {
  let out = '';
  let done = 0;
  let open: Span | undefined;
  const close = (): void => {
    if (open === undefined) return;
    out += text.slice(done, open.start) + REDACTED;
    done = open.end;
  };
  const inOrder = spans.filter((s) => s.start < s.end).sort((a, b) => a.start - b.start);
  for (const span of inOrder) {
    if (open !== undefined && span.start < open.end) {
      open = { start: open.start, end: Math.max(open.end, span.end) };
      continue;
    }
    close();
    open = span;
  }
  close();
  return out + text.slice(done);
}
