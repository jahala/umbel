import type { Env } from '../core/env.ts';
import { UmbelUsageError } from '../core/errors.ts';
import { ExecHostSchema } from '../core/host.ts';
import { defaultDeps } from '../operations/deps.ts';
import { print, printJson } from './output.ts';
import type { VerbArgs } from './verbs.ts';

const store = defaultDeps.hostState;

// `umbel host`: the hosts a worker can run on.
export async function hostVerb(
  args: VerbArgs<'host'>,
  switches: ReadonlySet<string>,
  env: Env,
): Promise<number> {
  refuseUnused(args, switches);
  if (args.action === 'ls') await list(switches.has('json'), env);
  else if (args.action === 'add') await add(args, env);
  else await remove(args.name, switches.has('force'), env);
  return 0;
}

// What each action takes. The rest would be dropped, and a caller would not know.
const TAKES: Record<VerbArgs<'host'>['action'], readonly string[]> = {
  add: ['NAME', '--command'],
  ls: ['--json'],
  rm: ['NAME', '--force'],
};

function refuseUnused(
  { action, name, command }: VerbArgs<'host'>,
  switches: ReadonlySet<string>,
): void {
  const given = [
    ...(name !== undefined ? ['NAME'] : []),
    ...(command !== undefined ? ['--command'] : []),
    ...[...switches].map((name) => `--${name}`),
  ];
  const unused = given.filter((one) => !TAKES[action].includes(one));
  if (unused.length === 0) return;
  throw new UmbelUsageError(
    `host ${action} takes ${TAKES[action].join(' and ')}, not ${unused.join(' or ')}.`,
  );
}

async function list(json: boolean, env: Env): Promise<void> {
  const hosts = await store.readHosts(env);
  if (json) return printJson(hosts);
  if (hosts.length === 0) {
    return print('No hosts. Add one with umbel host add NAME --command ARGV...\n');
  }
  const width = Math.max(4, ...hosts.map((h) => h.name.length));
  print(`${'NAME'.padEnd(width)}  COMMAND\n`);
  for (const h of hosts) print(`${h.name.padEnd(width)}  ${h.command.join(' ')}\n`);
}

async function add({ name, command }: VerbArgs<'host'>, env: Env): Promise<void> {
  const host = ExecHostSchema.safeParse({ kind: 'exec', name, command: command ?? [] });
  if (!host.success) {
    const why = host.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new UmbelUsageError(`host add NAME --command ARGV...: ${why}`);
  }
  const hosts = await store.readHosts(env);
  if (hosts.some((h) => h.name === host.data.name)) {
    throw new UmbelUsageError(`host ${host.data.name} exists; remove it first.`);
  }
  await store.writeHosts([...hosts, host.data], env);
  print(`added host ${host.data.name}\n`);
}

// A record that outlived its host would leave a session no verb can reach, so a
// host that still holds sessions stays. --force is for one that is gone for
// good: its sessions cannot be pruned through it, and only their records go.
async function remove(name: string | undefined, force: boolean, env: Env): Promise<void> {
  const hosts = await store.readHosts(env);
  if (!hosts.some((h) => h.name === name)) {
    throw new UmbelUsageError(`host rm: no host named ${name ?? '(none given)'}.`);
  }
  const sessions = (await store.listRemote(env))
    .filter(([, record]) => record.host === name)
    .map(([session]) => session);
  if (sessions.length > 0 && !force) {
    throw new UmbelUsageError(
      `host ${name} still holds ${sessions.join(', ')}. ` +
        'Remove them first with umbel kill --purge or umbel prune, or, for a host that is ' +
        'gone, drop their records with umbel host rm --force.',
    );
  }
  for (const session of sessions) {
    await store.removeRemote(session, env);
    print(`dropped record ${session}\n`);
  }
  await store.writeHosts(
    hosts.filter((h) => h.name !== name),
    env,
  );
  print(`removed host ${name}\n`);
}
