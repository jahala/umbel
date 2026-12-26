import type { Env } from '../core/env.ts';
import {
  HOST_UNREACHABLE_EXIT_CODE,
  HostUnreachableError,
  UmbelUsageError,
} from '../core/errors.ts';
import { LOCAL_HOST, resolveHost } from '../core/host.ts';
import { redactJson } from '../core/redact.ts';
import { WAIT_EXIT_CODES } from '../core/wait-reasons.ts';
import { defaultDeps } from '../operations/deps.ts';
import type { KillManyOpts, KillResult } from '../operations/kill.ts';
import {
  killEverywhere,
  type Listing,
  pruneEverywhere,
  remoteTargetOf,
  type SessionVerbs,
  spawnOn,
  statusEverywhere,
  verbsFor,
} from '../operations/remote.ts';
import { type Parsed, parseVerb } from './argv.ts';
import { hostVerb } from './host-verb.ts';
import { runMcpServer } from './mcp.ts';
import { errorExitCode, note, print, printError, printJson } from './output.ts';
import { runP } from './p.ts';
import { statusTable } from './status-table.ts';
import { helpPage, P_HELP, VERB_HELP, verbHelpText, verbListLines } from './verb-help.ts';
import {
  killRequest,
  PModeSchema,
  pModeRequest,
  pruneRequest,
  spawnRequest,
  type VerbArgs,
  type VerbName,
  VerbSchemas,
  waitRequest,
} from './verbs.ts';
import { VERSION } from './version.ts';
import { waitPayload, waitReport } from './wait-report.ts';
import { runWorkflow } from './workflow.ts';

const HELP = `umbel — remote-control an interactive agent CLI over tmux
           (claude, codex, gemini, opencode, agy)

Usage:
  umbel <verb> [flags...]    Supervisor verbs
  umbel <verb> --help        That verb's flags and exit codes
  umbel -p [PROMPT]          Drop-in for claude -p (umbel -p --help)
  umbel --help               Show this global usage
  umbel --version            Show version

Verbs:
${verbListLines()}

Exit codes:
  0    Success
  1    Generic error (session dead, tmux failure, session not created,
       worker cannot be run unattended or read-only)
  2    Usage error (bad flags, missing required argument, unknown verb, unsupported option)
  69   Host unreachable — a host's command could not run or did not answer
  122  wait provider-error — the provider refused the turn, or it ended in an error
  123  wait idle — pane, events and transcript still for --idle-timeout
  124  wait timeout — hard deadline hit
  125  wait dead — worker exited before finishing its turn
  126  wait input — worker is blocked waiting for input (permission / prompt /
       usage limit); spawn refused: the CLI needs a person to sign in first
  130  Aborted (SIGINT)

-p and a workflow step end with the code of the wait inside them.
`;

// The environment umbel itself runs with. Named, not process.env whole: what is
// in here is handed on to every worker (umbel#93).
function cliEnv(): Env {
  return { UMBEL_STATE: defaultDeps.fs.canonicalStateDir(process.env.UMBEL_STATE) };
}

const transcriptCount = (found: readonly { bytes: number }[]): string => {
  const megabytes = found.reduce((sum, { bytes }) => sum + bytes, 0) / 1e6;
  return `${found.length} transcripts (${megabytes.toFixed(1)} MB)`;
};

// Runs a fake CLI in place of whichever provider was asked for. Tests use it.
const binOverride = (): string | undefined => process.env.UMBEL_CLAUDE_BIN;

export async function runCli(argv: readonly string[]): Promise<number> {
  const [first, ...rest] = argv[0] === '--' ? argv.slice(1) : argv;
  if (first === undefined) {
    print(HELP);
    return 2;
  }
  const verb = Object.hasOwn(VERBS, first) ? (first as VerbName) : undefined;
  // Past `--command` stands a host's own command line, and past `--` plain text.
  const cut = argv.findIndex((token, i) => i > 0 && (token === '--' || token === '--command'));
  const own = cut === -1 ? argv : argv.slice(0, cut);
  const pMode = verb === undefined && own.some((token) => token === '-p' || token === '--print');

  if (own.some((token) => token === '--help' || token === '-h')) {
    print(pMode ? helpPage('-p', P_HELP) : (verbHelpText(first) ?? HELP));
    return 0;
  }
  if (first === '--version') {
    print(`umbel ${VERSION}\n`);
    return 0;
  }
  const json =
    own.includes('--json') || (pMode && /(^| )--output-format[ =]json( |$)/.test(own.join(' ')));
  try {
    if (pMode)
      return await pVerb(
        argv.filter((t, i) => !((t === '-p' || t === '--print') && (cut === -1 || i < cut))),
      );
    if (verb !== undefined) return await VERBS[verb](rest);
  } catch (err) {
    printError(err, json);
    return errorExitCode(err);
  }
  note(`unknown verb '${first}'`);
  process.stderr.write(HELP);
  return 2;
}

// Aborted by Ctrl-C, by a caller's time limit or by a terminal that closes, so a
// command that started workers can end them first. A second one ends umbel at once.
function cancelled(): AbortSignal {
  const stop = new AbortController();
  for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.once(name, () => stop.abort());
  }
  return stop.signal;
}

// ---------------------------------------------------------------------------
// -p
// ---------------------------------------------------------------------------

async function pVerb(argv: readonly string[]): Promise<number> {
  const { args } = parseVerb('-p', P_HELP, PModeSchema, argv);
  const prompt = args.prompt ?? (process.stdin.isTTY ? '' : await Bun.stdin.text());
  if (prompt.trim() === '') throw new UmbelUsageError('-p: no prompt provided');
  const result = await runP({
    ...pModeRequest(args, prompt),
    env: cliEnv(),
    bin: binOverride(),
    signal: cancelled(),
  });
  if (args.outputFormat === 'json') printJson(result);
  else print(`${result.text}\n`);
  return 0;
}

// ---------------------------------------------------------------------------
// The verbs
// ---------------------------------------------------------------------------

// Asked for with a dash, where `-p` reads stdin by itself: an agent that forgot
// the prompt would otherwise wait for ever on a pipe nobody closes. The last line
// break is the file's, as in "$(cat file)".
async function promptOnStdin(): Promise<string> {
  const text = (await Bun.stdin.text()).replace(/\n+$/, '');
  if (text.trim() === '')
    throw new UmbelUsageError('send: - reads the prompt from stdin, which was empty');
  return text;
}

type Run<V extends VerbName> = (
  args: VerbArgs<V>,
  json: boolean,
  switches: ReadonlySet<string>,
) => Promise<number>;

// A verb's command line, read by its help page and checked by its schema.
function verb<V extends VerbName>(
  name: V,
  run: Run<V>,
): (argv: readonly string[]) => Promise<number> {
  return async (argv) => {
    const { args, switches }: Parsed<VerbArgs<V>> = parseVerb(
      name,
      VERB_HELP[name],
      VerbSchemas[name],
      argv,
    );
    return await run(args, switches.has('json'), switches);
  };
}

// A verb on one session, run wherever that session is, whose answer is text or,
// with --json, an object.
async function answer<T>(
  name: string,
  json: boolean,
  ask: (verbs: SessionVerbs, on: { name: string; env: Env }) => Promise<T>,
  text: (value: T) => string,
): Promise<number> {
  const env = cliEnv();
  const value = await ask(await verbsFor(name, env), { name, env });
  if (json) printJson(value);
  else print(text(value));
  return 0;
}

const VERBS: Record<VerbName, (argv: readonly string[]) => Promise<number>> = {
  spawn: verb('spawn', async ({ host, ...args }, json) => {
    const env = cliEnv();
    const on = resolveHost(host, await defaultDeps.hostState.readHosts(env));
    const result = await spawnOn(on, { ...spawnRequest(args), env, bin: binOverride() });
    if (json) printJson(result);
    else print(`spawned: ${result.session.name}\n`);
    return 0;
  }),

  send: verb('send', async (args, json) => {
    const prompt = args.prompt === '-' ? await promptOnStdin() : args.prompt;
    return await answer(
      args.name,
      json,
      (verbs, on) => verbs.send({ ...on, prompt }),
      () => '',
    );
  }),

  wait: verb('wait', async (args, json) => {
    const env = cliEnv();
    const { name } = args;
    const result = await (await verbsFor(name, env)).wait({ name, env, ...waitRequest(args) });
    if (json) printJson(waitPayload(result));
    else process.stderr.write(waitReport(name, result));
    return WAIT_EXIT_CODES[result.reason];
  }),

  status: verb('status', async (args, json) =>
    printListing(await statusEverywhere({ ...args, env: cliEnv() }), json),
  ),

  ls: verb('ls', async (args, json) =>
    printListing(await statusEverywhere({ ...args, env: cliEnv() }), json),
  ),

  kill: verb('kill', async (args, json) => {
    const request = killRequest(args);
    const { results, unreachable } = await killEverywhere({ ...request, env: cliEnv() });
    if (json) printJson(results);
    else if (results.length === 0) print(`no live sessions matched ${selectorLabel(request)}\n`);
    else for (const result of results) print(`${killLine(result)}\n`);
    // A name that was never a session is as much a miss as one that failed: the
    // caller asked for a fleet and did not get all of it.
    if (unreachable.length > 0) return HOST_UNREACHABLE_EXIT_CODE;
    return results.some((r) => r.outcome === 'not-found' || r.outcome === 'failed') ? 1 : 0;
  }),

  prune: verb('prune', async (args, json) => {
    const { unreachable, ...swept } = await pruneEverywhere({
      ...pruneRequest(args),
      env: cliEnv(),
      bin: binOverride(),
    });
    if (json) {
      printJson(swept);
    } else {
      const { removed, kept, live, notFound, runs, transcripts, refused } = swept;
      const took = args.dryRun ? 'would remove' : 'removed';
      for (const name of removed) print(`${took} ${name}\n`);
      for (const id of runs) print(`${took} workflow run ${id}\n`);
      for (const { provider, id } of transcripts) print(`${took} ${provider} transcript ${id}\n`);
      for (const name of live) print(`kept ${name} (live)\n`);
      for (const name of notFound) print(`not found ${name}\n`);
      for (const { provider, id, reason } of refused) {
        print(`could not delete ${provider} transcript ${id}: ${reason}\n`);
      }
      const counts = [
        `${removed.length} ${args.dryRun ? 'to remove' : 'removed'}`,
        `${kept.length} kept`,
        ...(runs.length > 0 ? [`${runs.length} workflow runs`] : []),
        ...(transcripts.length > 0 ? [transcriptCount(transcripts)] : []),
        ...(live.length > 0 ? [`${live.length} live`] : []),
        ...(notFound.length > 0 ? [`${notFound.length} not found`] : []),
        ...(refused.length > 0 ? [`${refused.length} not deleted`] : []),
      ];
      print(`${counts.join(', ')}\n`);
    }
    return (
      reportUnreachable(unreachable, 'were not pruned', json) ||
      (swept.notFound.length + swept.refused.length > 0 ? 1 : 0)
    );
  }),

  attach: verb('attach', async ({ name }) => {
    const env = cliEnv();
    const remote = await remoteTargetOf(name, env);
    if (remote !== undefined) {
      throw new UmbelUsageError(
        `attach: ${name} runs on host '${remote.host.name}', and attach reaches local workers only. ` +
          `Watch it with umbel capture ${name}.`,
      );
    }
    return await defaultDeps.tmux.attach(name, env);
  }),

  read: verb('read', ({ name }, json) =>
    answer(
      name,
      json,
      (verbs, on) => verbs.read(on),
      ({ text }) => `${text}\n`,
    ),
  ),

  actions: verb('actions', ({ name }, json) =>
    json
      ? answer(name, json, (verbs, on) => verbs.actionsManifest(on), String)
      : answer(
          name,
          json,
          (verbs, on) => verbs.actions(on),
          (text) => `${text}\n`,
        ),
  ),

  diff: verb('diff', ({ name, from, to }, json) =>
    answer(
      name,
      json,
      async (verbs, on) => ({ text: await verbs.diff({ ...on, from, to }) }),
      ({ text }) => `${text}\n`,
    ),
  ),

  capture: verb('capture', ({ name, lines }, json) =>
    answer(
      name,
      json,
      (verbs, on) => verbs.capture({ ...on, lines }),
      ({ text, source }) => {
        // On stderr, so a pipe still gets only the screen.
        if (source === 'dead') note(`${name} has no pane; last screen from events/dead`);
        return text;
      },
    ),
  ),

  logs: verb('logs', async ({ name, follow }, json) => {
    if (!follow) {
      return await answer(
        name,
        json,
        async (verbs, on) => ({ text: await verbs.logs(on) }),
        ({ text }) => text,
      );
    }
    if (json) throw new UmbelUsageError('logs: --json prints the log once; drop --follow');
    return await followLogs(name);
  }),

  run: verb('run', async ({ file }) => {
    const { runId, failedStep } = await runWorkflow({
      file,
      env: cliEnv(),
      bin: binOverride(),
      signal: cancelled(),
    });
    if (failedStep !== undefined) {
      note(`workflow failed at step '${failedStep.worker}': ${failedStep.error.message}`);
      return errorExitCode(failedStep.error);
    }
    print(`workflow completed: runId=${runId}\n`);
    return 0;
  }),

  mcp: verb('mcp', async () => {
    await runMcpServer({ env: cliEnv() });
    return 0;
  }),

  redact: verb('redact', async () => {
    const bytes = await Bun.stdin.bytes();
    let value: unknown;
    try {
      value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    } catch {
      // The parser's own message quotes what it could not read.
      throw new Error('redact: stdin is not JSON');
    }
    printJson(redactJson(value));
    return 0;
  }),

  host: verb('host', (args, _json, switches) => hostVerb(args, switches, cliEnv())),
};

// The sessions that answered are printed whatever the hosts did.
function printListing({ entries, unreachable }: Listing, json: boolean): number {
  if (json) printJson(entries);
  else print(entries.length === 0 ? 'No sessions found.\n' : statusTable(entries));
  return reportUnreachable(unreachable, 'are not listed', json);
}

// A host that did not answer is said on stderr, and the exit code says the
// answer is short.
function reportUnreachable(
  hosts: readonly HostUnreachableError[],
  sessions: string,
  json: boolean,
): number {
  for (const { hostName, detail } of hosts) {
    printError(new HostUnreachableError(hostName, `${detail}; its sessions ${sessions}`), json);
  }
  return hosts.length > 0 ? HOST_UNREACHABLE_EXIT_CODE : 0;
}

function killLine({ name, outcome, error }: KillResult): string {
  switch (outcome) {
    case 'killed':
      return `killed ${name}`;
    case 'would-kill':
      return `would kill ${name}`;
    case 'already-dead':
      return `already dead ${name}`;
    case 'not-found':
      return `not found ${name}`;
    case 'failed':
      return `failed ${name}: ${error ?? 'unknown error'}`;
  }
}

function selectorLabel({ prefix, repo }: KillManyOpts): string {
  return [
    ...(prefix !== undefined ? [`--prefix ${prefix}`] : []),
    ...(repo !== undefined ? [`--repo ${repo}`] : []),
  ].join(' ');
}

// A local file is cheap to read again; a host costs a command each time.
const FOLLOW_LOCAL_MS = 200;
const FOLLOW_HOST_MS = 2000;

// Until the person stops it, so it only ever ends as cancelled.
async function followLogs(name: string): Promise<number> {
  const env = cliEnv();
  const signal = cancelled();
  const verbs = await verbsFor(name, env);
  const everyMs = verbs.host === LOCAL_HOST ? FOLLOW_LOCAL_MS : FOLLOW_HOST_MS;
  let seen = 0;
  while (!signal.aborted) {
    const log = await verbs.logs({ name, env });
    print(log.slice(seen));
    seen = Math.max(seen, log.length);
    await Bun.sleep(everyMs);
  }
  return WAIT_EXIT_CODES.aborted;
}
