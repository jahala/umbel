import type { VerbName } from './verbs.ts';

// ---------------------------------------------------------------------------
// VerbHelp — what `umbel <verb> --help` prints
// ---------------------------------------------------------------------------
//
// The rows are also the CLI's grammar: faces/argv.ts reads a verb's flags and
// positionals from them, so a flag that is not documented here does not exist.
// A flag row names the schema field it fills (the flag is that field's
// kebab-case name) or a flag of the CLI's own. It takes a value when it has an
// `arg`, and the whole rest of the line when that ends in `...`. A test compares
// the rows against the schemas, so a new field cannot go undocumented.

export interface VerbFlagHelp {
  readonly field?: string;
  readonly flag?: string;
  readonly arg?: string;
  readonly description: string;
  // Other spellings the parser accepts for the same flag.
  readonly also?: readonly string[];
  // Can be given more than once, each adding to the last.
  readonly repeat?: true;
}

interface VerbPositionalHelp {
  // `[NAME]` may be left out; `NAME...` takes all that are left.
  readonly token: string;
  // The schema field it fills.
  readonly field: string;
  readonly description: string;
}

interface VerbExitCodeHelp {
  readonly code: number;
  readonly meaning: string;
}

export interface VerbHelp {
  // The one-line description the global usage lists.
  readonly summary: string;
  readonly usage: string;
  readonly positionals: readonly VerbPositionalHelp[];
  readonly flags: readonly VerbFlagHelp[];
  // Only where they differ from the global table in `umbel --help`.
  readonly exitCodes?: readonly VerbExitCodeHelp[];
  // Schema fields the MCP tool takes and the CLI does not.
  readonly mcpOnlyFields?: readonly string[];
  readonly note?: string;
}

export const VERB_HELP: Record<VerbName, VerbHelp> = {
  spawn: {
    summary: 'Create a new session running a provider CLI',
    usage: 'umbel spawn [--json] [NAME] [--host HOST] [flags...]',
    positionals: [
      {
        token: '[NAME]',
        field: 'name',
        description: 'Session name; also --name. Default: anon-XXXXXX.',
      },
    ],
    flags: [
      { field: 'name', arg: 'NAME', description: 'Session name; also the first positional.' },
      {
        field: 'cwd',
        arg: 'PATH',
        description: 'Working directory for the worker. Default: $PWD.',
      },
      {
        field: 'provider',
        arg: 'PROVIDER',
        description: 'CLI to launch: claude, codex, gemini, opencode or agy. Default: claude.',
      },
      {
        field: 'model',
        arg: 'MODEL',
        description: 'Provider model. opencode and agy check it against their own model list.',
      },
      {
        field: 'allowedTools',
        arg: 'TOOLS',
        description: 'Comma-separated tools the worker may use without a prompt. Claude only.',
        also: ['--allowedTools'],
      },
      {
        field: 'permissionMode',
        arg: 'MODE',
        description: 'Provider permission mode. An explicit mode wins over --unattended.',
        also: ['--permissionMode'],
      },
      {
        field: 'unattended',
        description: 'No human present: suppress every prompt the provider would raise.',
      },
      {
        field: 'readOnly',
        description:
          'The system refuses every write but to $UMBEL_SCRATCH, temp files and CLI state.',
      },
      {
        field: 'clean',
        description:
          'Without your instructions, memory, settings, skills, plugins and MCP servers, which a worker loads otherwise. Claude only.',
      },
      {
        field: 'env',
        arg: 'KEY[=VALUE]',
        description: 'Worker variable, repeatable. A bare KEY passes yours by name.',
        repeat: true,
      },
      {
        field: 'host',
        arg: 'HOST',
        description: 'Run the worker on this host (see umbel host). Default: local.',
      },
      { flag: '--json', description: 'Print {session} as one JSON object.' },
    ],
    exitCodes: [
      { code: 0, meaning: 'The worker started and is ready.' },
      {
        code: 1,
        meaning: 'The worker was not created, or cannot be run unattended or read-only.',
      },
      { code: 2, meaning: 'Usage error: bad flags, unknown provider, unsupported option.' },
      { code: 126, meaning: 'The CLI needs a person to sign in on this machine.' },
      { code: 69, meaning: "The host's command could not run or did not answer." },
    ],
  },
  send: {
    summary: 'Send a prompt to a session',
    usage: 'umbel send [--json] <name> <prompt>',
    positionals: [
      { token: 'NAME', field: 'name', description: 'Session name.' },
      {
        token: 'PROMPT',
        field: 'prompt',
        description: 'Prompt text, or - to read it from stdin; also --prompt.',
      },
    ],
    flags: [
      {
        flag: '--json',
        description: 'Print {sinceMtime}, which ties a later wait --since to this prompt.',
      },
      { field: 'prompt', arg: 'PROMPT', description: 'Prompt text; also the second positional.' },
    ],
    exitCodes: [
      { code: 0, meaning: 'The prompt landed and a turn started.' },
      {
        code: 1,
        meaning: 'The prompt was not submitted, no turn started, or the session died.',
      },
      { code: 2, meaning: 'Usage error: a missing name or prompt.' },
    ],
  },
  wait: {
    summary: 'Wait for a session to finish',
    usage: 'umbel wait [--json] <name> [--until stop|file|pattern] [flags...]',
    positionals: [{ token: 'NAME', field: 'name', description: 'Session name.' }],
    flags: [
      {
        flag: '--json',
        description: 'Print one JSON object instead of the human-readable report.',
      },
      { field: 'name', arg: 'NAME', description: 'Session name; also the first positional.' },
      {
        field: 'until',
        arg: 'stop|file|pattern',
        description: 'Condition to wait on. Default: stop.',
      },
      {
        field: 'file',
        arg: 'PATH',
        description: 'Path to wait for, from the current directory; required with --until file.',
      },
      {
        field: 'pattern',
        arg: 'REGEX',
        description: 'Regex matched on the pane; required with --until pattern.',
      },
      {
        field: 'timeout',
        arg: 'DURATION',
        description: 'Hard deadline, e.g. 5m, 30s, 1h. Default: 30m.',
      },
      {
        field: 'idleTimeout',
        arg: 'DURATION',
        description: 'Settle idle after this long with nothing moving. Off by default.',
      },
      {
        field: 'sinceMtime',
        flag: '--since',
        arg: 'MTIME',
        description: 'The sinceMtime umbel send --json printed. Default: the turn now open.',
      },
    ],
    exitCodes: [
      { code: 0, meaning: 'The condition was met: stop, file or pattern.' },
      {
        code: 122,
        meaning: 'provider-error: the provider refused the turn, or it ended in an error.',
      },
      { code: 123, meaning: 'idle: nothing moved for --idle-timeout.' },
      { code: 124, meaning: 'timeout: the hard deadline was hit.' },
      { code: 125, meaning: 'dead: the worker exited before finishing its turn.' },
      { code: 126, meaning: 'input: the worker needs an answer, or a person to sign in.' },
      { code: 130, meaning: 'aborted.' },
    ],
  },
  status: {
    summary: 'Show session status (live sessions when no name is given)',
    usage: 'umbel status [name] [flags...]',
    positionals: [
      { token: '[NAME]', field: 'name', description: 'One session; omit to list live sessions.' },
    ],
    flags: [
      { flag: '--json', description: 'Print the entries as a JSON array.' },
      { field: 'name', arg: 'NAME', description: 'One session; also the first positional.' },
      { field: 'all', description: 'Include dead sessions (tombstones).' },
      { field: 'repo', arg: 'PATH', description: 'Only sessions of the repository at PATH.' },
    ],
  },
  ls: {
    summary: 'List live sessions (--all includes dead ones, --repo one repository)',
    usage: 'umbel ls [flags...]',
    positionals: [],
    flags: [
      { flag: '--json', description: 'Print the entries as a JSON array.' },
      { field: 'all', description: 'Include dead sessions (tombstones).' },
      { field: 'repo', arg: 'PATH', description: 'Only sessions of the repository at PATH.' },
    ],
  },
  kill: {
    summary: 'Kill sessions by name or by --prefix / --repo (--dry-run lists)',
    usage: 'umbel kill [--json] <name>... | --prefix PREFIX [--repo PATH] [flags...]',
    positionals: [
      {
        token: '[NAME...]',
        field: 'names',
        description: 'Session names. Cannot be mixed with --prefix or --repo.',
      },
    ],
    flags: [
      {
        field: 'prefix',
        arg: 'PREFIX',
        description: 'Kill live sessions whose name starts with PREFIX.',
      },
      { field: 'repo', arg: 'PATH', description: 'Narrow the kill to one repository.' },
      { field: 'dryRun', flag: '--dry-run', description: 'List the targets and kill nothing.' },
      { field: 'purge', description: "Remove each session's directory too." },
      {
        flag: '--json',
        description: 'Print one {name, outcome} entry per session as a JSON array.',
      },
    ],
    exitCodes: [
      { code: 0, meaning: 'Every session was killed or already dead.' },
      { code: 1, meaning: 'A name was not found, or a kill failed.' },
      {
        code: 2,
        meaning: 'Usage error: no names and no selector, or both forms mixed.',
      },
    ],
  },
  prune: {
    summary: 'Sweep dead sessions and finished workflow runs (--dry-run lists)',
    usage:
      'umbel prune [--json] [<name>... | --prefix PREFIX [--repo PATH]] [--older-than DURATION] [--transcripts]',
    positionals: [
      {
        token: '[NAME...]',
        field: 'names',
        description: 'Session names. Cannot be mixed with --prefix or --repo.',
      },
    ],
    flags: [
      {
        field: 'prefix',
        arg: 'PREFIX',
        description: 'Dead sessions whose name starts with PREFIX.',
      },
      { field: 'repo', arg: 'PATH', description: 'Narrow the sweep to one repository.' },
      {
        field: 'olderThan',
        arg: 'DURATION',
        description: 'Keep what ended more recently than this, e.g. 24h or 30d.',
      },
      {
        field: 'transcripts',
        description: 'Delete codex transcripts not written to since --older-than, too.',
      },
      { field: 'dryRun', flag: '--dry-run', description: 'List the targets and remove nothing.' },
      { flag: '--json', description: 'Print the sweep as one JSON object, a list per outcome.' },
    ],
    exitCodes: [
      { code: 0, meaning: 'Every selected session was swept or spared.' },
      { code: 1, meaning: 'A named session was not found, or a transcript was not deleted.' },
      {
        code: 2,
        meaning: 'Usage error: names and a selector mixed, or a flag without its value.',
      },
    ],
  },
  attach: {
    summary: 'Attach to a session',
    usage: 'umbel attach <name>',
    positionals: [{ token: 'NAME', field: 'name', description: 'Session name.' }],
    flags: [
      { field: 'name', arg: 'NAME', description: 'Session name; also the first positional.' },
    ],
  },
  read: {
    summary: 'Read the last assistant message',
    usage: 'umbel read [--json] <name>',
    positionals: [{ token: 'NAME', field: 'name', description: 'Session name.' }],
    flags: [
      { flag: '--json', description: 'Print {text, usage} instead of the bare text.' },
      { field: 'name', arg: 'NAME', description: 'Session name; also the first positional.' },
    ],
    mcpOnlyFields: ['head', 'tail', 'section', 'full'],
    note:
      'The MCP tool umbel_read also takes head, tail, section and full to window a long answer, ' +
      'and a view: actions, diff, screen (capture) or log (logs).',
  },
  actions: {
    summary: 'Digest of what a worker did (tools, files, errors)',
    usage: 'umbel actions [--json] <name>',
    positionals: [{ token: 'NAME', field: 'name', description: 'Session name.' }],
    flags: [
      { flag: '--json', description: 'Print the raw ActionManifest as one JSON object.' },
      { field: 'name', arg: 'NAME', description: 'Session name; also the first positional.' },
    ],
  },
  diff: {
    summary: 'Text diff between two turns of a session',
    usage: 'umbel diff [--json] <name> [--from N] [--to N]',
    positionals: [{ token: 'NAME', field: 'name', description: 'Session name.' }],
    flags: [
      { field: 'name', arg: 'NAME', description: 'Session name; also the first positional.' },
      {
        field: 'from',
        arg: 'N',
        description: 'Base turn index; negative counts from the end. Default: the previous turn.',
      },
      {
        field: 'to',
        arg: 'N',
        description: 'Target turn index; negative counts from the end. Default: the latest.',
      },
      { flag: '--json', description: 'Print {text} instead of the bare diff.' },
    ],
  },
  capture: {
    summary: 'Capture the last N tmux pane lines',
    usage: 'umbel capture [--json] <name> [--lines N]',
    positionals: [{ token: 'NAME', field: 'name', description: 'Session name.' }],
    flags: [
      { field: 'name', arg: 'NAME', description: 'Session name; also the first positional.' },
      { field: 'lines', arg: 'N', description: 'Number of pane lines. Default: 100.' },
      {
        flag: '--json',
        description: 'Print {text, source}; source is pane, or dead for a saved screen.',
      },
    ],
    note: 'For watching a worker. Read its answer with umbel read, never by parsing the pane.',
  },
  logs: {
    summary: "Tail a session's event log",
    usage: 'umbel logs [--json] <name> [--follow]',
    positionals: [{ token: 'NAME', field: 'name', description: 'Session name.' }],
    flags: [
      { field: 'name', arg: 'NAME', description: 'Session name; also the first positional.' },
      {
        field: 'follow',
        description: 'Keep printing new entries. Stop with Ctrl-C.',
        also: ['-f'],
      },
      { flag: '--json', description: 'Print {text} once. Not with --follow.' },
    ],
  },
  run: {
    summary: 'Run a workflow YAML file',
    usage: 'umbel run <file>',
    positionals: [{ token: 'FILE', field: 'file', description: 'Workflow YAML file.' }],
    flags: [],
  },
  mcp: {
    summary: 'Start the MCP server',
    usage: 'umbel mcp',
    positionals: [],
    flags: [],
    note: 'Speaks MCP on stdio. A host launches it; it is not for interactive use.',
  },
  redact: {
    summary: 'Take the secrets out of a JSON value (used by umbel hooks)',
    usage: 'umbel redact < JSON',
    positionals: [],
    flags: [],
    note: 'Reads one JSON value on stdin and prints it with every secret replaced by [REDACTED].\nPrints nothing and exits 1 when stdin is not JSON.',
  },
  host: {
    summary: 'Name the hosts a worker can run on (add, ls, rm)',
    usage:
      'umbel host add NAME --command ARGV... | umbel host ls [--json] | umbel host rm NAME [--force]',
    positionals: [
      { token: 'ACTION', field: 'action', description: 'add, ls or rm.' },
      {
        token: '[NAME]',
        field: 'name',
        description: 'The host name; local is this machine.',
      },
    ],
    flags: [
      {
        field: 'command',
        arg: 'ARGV...',
        description: 'With add: everything after it is a command that runs umbel there.',
      },
      { flag: '--json', description: 'With ls: print the hosts as a JSON array.' },
      {
        flag: '--force',
        description:
          "With rm: also drop the records of the host's sessions, for a host that is gone.",
      },
    ],
    exitCodes: [
      { code: 0, meaning: 'Done.' },
      { code: 2, meaning: 'Usage error: an unknown host, a taken name, or a host still in use.' },
    ],
    note:
      'A host command runs another umbel, for example `env UMBEL_STATE=/tmp/x umbel`. ' +
      'Spawn there with umbel spawn --host NAME; every other verb follows the session.',
  },
};

export const flagSpelling = (row: VerbFlagHelp): string =>
  row.flag ?? `--${(row.field ?? '').replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;

function columnRows(rows: ReadonlyArray<readonly [string, string]>): string {
  const width = Math.max(...rows.map(([head]) => head.length));
  return rows.map(([head, text]) => `  ${head.padEnd(width)}  ${text}`).join('\n');
}

// The Verbs block of the global usage, from the same table as the per-verb
// pages, so every listed verb has a page.
export function verbListLines(): string {
  return (Object.entries(VERB_HELP) as Array<[VerbName, VerbHelp]>)
    .map(([verb, help]) => `  ${verb.padEnd(9)}${help.summary}`)
    .join('\n');
}

// ---------------------------------------------------------------------------
// umbel -p
// ---------------------------------------------------------------------------

export const P_HELP: VerbHelp = {
  summary: 'One prompt in, the answer out: a drop-in for claude -p',
  usage: 'umbel -p [PROMPT] [flags...]',
  positionals: [
    { token: '[PROMPT]', field: 'prompt', description: 'The prompt. Default: read from stdin.' },
  ],
  flags: [
    { field: 'name', arg: 'NAME', description: 'Continue this session, or start it.' },
    { field: 'resume', arg: 'NAME', description: 'Continue this session, which must exist.' },
    ...VERB_HELP.spawn.flags.filter((row) => row.field !== undefined && row.field !== 'name'),
    { field: 'outputFormat', arg: 'text|json', description: 'Default: text.' },
    { field: 'timeout', arg: 'DURATION', description: 'Hard deadline, e.g. 5m. Default: 30m.' },
  ],
  note: 'A session you do not name is removed once it has answered.',
};

// PURE. The whole page for one verb, or undefined when the verb is unknown.
export function verbHelpText(verb: string): string | undefined {
  if (!Object.hasOwn(VERB_HELP, verb)) return undefined;
  return helpPage(verb, VERB_HELP[verb as VerbName]);
}

export function helpPage(verb: string, help: VerbHelp): string {
  const sections: string[] = [`umbel ${verb}: ${help.summary}`, '', 'Usage:', `  ${help.usage}`];
  if (help.positionals.length > 0) {
    sections.push(
      '',
      'Positionals:',
      columnRows(help.positionals.map((row) => [row.token, row.description])),
    );
  }
  if (help.flags.length > 0) {
    sections.push(
      '',
      'Flags:',
      columnRows(
        help.flags.map((row) => [
          row.arg !== undefined ? `${flagSpelling(row)} ${row.arg}` : flagSpelling(row),
          row.also !== undefined && row.also.length > 0
            ? `${row.description} Also ${row.also.join(', ')}.`
            : row.description,
        ]),
      ),
    );
  }
  if (help.exitCodes !== undefined) {
    sections.push(
      '',
      'Exit codes:',
      columnRows(help.exitCodes.map((row) => [String(row.code), row.meaning])),
    );
  }
  if (help.note !== undefined) sections.push('', help.note);
  sections.push('', 'Run `umbel --help` for the other verbs and the exit codes not listed here.');
  return `${sections.join('\n')}\n`;
}
