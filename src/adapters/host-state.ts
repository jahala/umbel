import { mkdir, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  HostsFileSchema,
  type RemoteHost,
  type RemoteRecord,
  RemoteRecordSchema,
} from '../core/host.ts';
import { stateDir } from './fs-state.ts';

// ---------------------------------------------------------------------------
// The hosts a caller named, and where each remote session lives
// ---------------------------------------------------------------------------
//
// $UMBEL_STATE/hosts.json holds the hosts; $UMBEL_STATE/remote/<session>.json
// holds one record per session that runs on a host. A record lives until the
// session is purged or pruned, as a local session directory does.

type Env = Record<string, string | undefined>;

function hostsPath(env: Env): string {
  return join(stateDir(env), 'hosts.json');
}

function remoteDir(env: Env): string {
  return join(stateDir(env), 'remote');
}

// Written beside the target and renamed over it, so a reader never sees half a
// file.
async function writeAtomic(path: string, dir: string, body: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, body, 'utf8');
  await rename(tmp, path);
}

export async function readHosts(env: Env = {}): Promise<RemoteHost[]> {
  const file = Bun.file(hostsPath(env));
  if (!(await file.exists())) return [];
  return HostsFileSchema.parse(JSON.parse(await file.text())).hosts;
}

export async function writeHosts(hosts: readonly RemoteHost[], env: Env = {}): Promise<void> {
  const body = `${JSON.stringify(HostsFileSchema.parse({ hosts }), null, 2)}\n`;
  await writeAtomic(hostsPath(env), stateDir(env), body);
}

export async function readRemote(name: string, env: Env = {}): Promise<RemoteRecord | undefined> {
  const file = Bun.file(join(remoteDir(env), `${name}.json`));
  if (!(await file.exists())) return undefined;
  return RemoteRecordSchema.parse(JSON.parse(await file.text()));
}

export async function writeRemote(
  name: string,
  record: RemoteRecord,
  env: Env = {},
): Promise<void> {
  const body = `${JSON.stringify(RemoteRecordSchema.parse(record), null, 2)}\n`;
  await writeAtomic(join(remoteDir(env), `${name}.json`), remoteDir(env), body);
}

export async function removeRemote(name: string, env: Env = {}): Promise<void> {
  try {
    await unlink(join(remoteDir(env), `${name}.json`));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}

// Every remote session this state root knows, by local name, sorted.
export async function listRemote(env: Env = {}): Promise<Array<[string, RemoteRecord]>> {
  let entries: string[];
  try {
    entries = await readdir(remoteDir(env));
  } catch {
    return [];
  }
  const names = entries
    .filter((e) => e.endsWith('.json'))
    .map((e) => e.slice(0, -'.json'.length))
    .sort();
  const out: Array<[string, RemoteRecord]> = [];
  for (const name of names) {
    const record = await readRemote(name, env);
    if (record !== undefined) out.push([name, record]);
  }
  return out;
}
