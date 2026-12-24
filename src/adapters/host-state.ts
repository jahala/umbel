import { readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import type { Env } from '../core/env.ts';
import {
  HostsFileSchema,
  type RemoteHost,
  type RemoteRecord,
  RemoteRecordSchema,
} from '../core/host.ts';
import { stateDir, writeJson } from './fs-state.ts';

// ---------------------------------------------------------------------------
// The hosts a caller named, and where each remote session lives
// ---------------------------------------------------------------------------
//
// $UMBEL_STATE/hosts.json holds the hosts; $UMBEL_STATE/remote/<session>.json
// holds one record per session that runs on a host. A record lives until the
// session is purged or pruned, as a local session directory does.

function hostsPath(env: Env): string {
  return join(stateDir(env), 'hosts.json');
}

function remoteDir(env: Env): string {
  return join(stateDir(env), 'remote');
}

export async function readHosts(env: Env = {}): Promise<RemoteHost[]> {
  const file = Bun.file(hostsPath(env));
  if (!(await file.exists())) return [];
  return HostsFileSchema.parse(JSON.parse(await file.text())).hosts;
}

export async function writeHosts(hosts: readonly RemoteHost[], env: Env = {}): Promise<void> {
  await writeJson(stateDir(env), 'hosts.json', HostsFileSchema.parse({ hosts }));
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
  await writeJson(remoteDir(env), `${name}.json`, RemoteRecordSchema.parse(record));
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
