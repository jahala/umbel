import { DurableObject } from 'cloudflare:workers';
import {
  DirectoryBackup,
  type DirectoryBackupGatewayBinding,
  type DirectoryBackupRecord,
} from '@cloudflare/sandbox';
import type { CloudExecAnswer, CloudExecRequest } from '../../src/core/host.ts';
import type { Env } from './env.ts';
import { keepAwake } from './keepalive.ts';

// ---------------------------------------------------------------------------
// Box: one Durable Object and one container, where umbel runs workers
// ---------------------------------------------------------------------------
//
// The container runs the same umbel as the Mac, as the non-root user `umbel`
// (Claude Code refuses unattended mode as root). Each verb is one exec of
// `umbel <verb> ... --json`. The box is kept awake by its alarm while a turn is
// open, backed up to R2 when none is, and restored when a stopped box starts.

export const BOX_USER = 'umbel';
export const BOX_HOME = '/home/umbel';
export const BOX_STATE = `${BOX_HOME}/.umbel`;
export const BOX_WORK = `${BOX_HOME}/work`;
export const BOX_CLAUDE = `${BOX_HOME}/.claude`;

// The CA the Worker's outbound handler terminates TLS with.
const CA_PATH = '/etc/cloudflare/certs/cloudflare-containers-ca.crt';

// The environment every exec runs with. No secret is in it: a worker's model
// key is a placeholder the outbound handler swaps (outbound.ts).
const BOX_ENV: Readonly<Record<string, string>> = Object.freeze({
  HOME: BOX_HOME,
  USER: BOX_USER,
  LOGNAME: BOX_USER,
  SHELL: '/bin/bash',
  LANG: 'C.UTF-8',
  PATH: `${BOX_HOME}/.local/bin:/usr/local/bin:/usr/bin:/bin`,
  UMBEL_STATE: BOX_STATE,
  // Claude keeps its settings, its onboarding file and its transcripts here, so
  // one backed-up directory holds all of them.
  CLAUDE_CONFIG_DIR: BOX_CLAUDE,
  NODE_EXTRA_CA_CERTS: CA_PATH,
  SSL_CERT_FILE: CA_PATH,
  CURL_CA_BUNDLE: CA_PATH,
  GIT_SSL_CAINFO: CA_PATH,
});

// What a backup saves: the worker's cwd, the box's umbel state root and the
// Claude home. Each is one R2 object; a new backup replaces the last.
export const BACKUP_DIRS: readonly string[] = [BOX_WORK, BOX_STATE, BOX_CLAUDE];
const BACKUP_BINDING = 'BACKUPS';
const BACKUP_PREFIX = 'box-backups/';

export const INSTANCE = 'basic';
// The box stops this long after its last request.
export const INACTIVITY_TIMEOUT_MS = 10 * 60 * 1000;
export const ALARM_INTERVAL_MS = 60_000;
const STATUS_TIMEOUT_MS = 30_000;
// A started container takes a moment before it can run a command.
const READY_DEADLINE_MS = 120_000;
const READY_PAUSE_MS = 250;
// The alarm log is evidence for a run, capped so it cannot grow for good.
const ALARM_LOG_KEPT = 200;

const STORAGE_BACKUPS = 'backups';
const STORAGE_ALARM_LOG = 'alarmLog';

export interface AlarmEntry {
  at: number;
  decision: 'awake' | 'slept' | 'stopped';
  detail: string;
}

export interface StartReport {
  started: boolean;
  readyMs: number;
  restored: string[];
}

export interface BoxState {
  running: boolean;
  alarmAt: number | null;
  backups: DirectoryBackupRecord[];
  alarmLog: AlarmEntry[];
}

type LoopbackExport = (options: { props: Record<string, unknown> }) => Fetcher;

function isMissingDirectory(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const value = error as { name?: unknown; code?: unknown };
  return value.name === 'SandboxFileError' && value.code === 'ENOENT';
}

export class Box extends DurableObject<Env> {
  // The in-flight setup, shared by every call that needs the container.
  private setup: Promise<string[]> | null = null;
  private store: DirectoryBackup | null = null;
  // Backups and restores run one at a time.
  private backupQueue: Promise<unknown> = Promise.resolve();

  private container(): Container {
    const container = this.ctx.container;
    if (container === undefined) throw new Error('This box has no container configured');
    return container;
  }

  private backups(): DirectoryBackup {
    if (this.store === null) {
      const gateway = (
        this.ctx.exports as unknown as { DirectoryBackupGateway: DirectoryBackupGatewayBinding }
      ).DirectoryBackupGateway;
      this.store = new DirectoryBackup(this.container(), gateway, {
        binding: BACKUP_BINDING,
        prefix: BACKUP_PREFIX,
      });
    }
    return this.store;
  }

  private serially<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.backupQueue.then(operation);
    this.backupQueue = result.catch(() => undefined);
    return result;
  }

  private execEnv(extra: Record<string, string>): Record<string, string> {
    const spike: Record<string, string> =
      this.env.UMBEL_CLAUDE_BIN !== undefined && this.env.UMBEL_CLAUDE_BIN !== ''
        ? { UMBEL_CLAUDE_BIN: this.env.UMBEL_CLAUDE_BIN }
        : {};
    // The box's own variables win: a caller's --env cannot move HOME or the
    // state root.
    return { ...extra, ...BOX_ENV, ...spike };
  }

  // Starts a stopped container and restores its backups; on a running one
  // after this object restarted, installs the timeout and the outbound
  // handlers again. Answers the directories it restored.
  private ensureSetUp(): Promise<string[]> {
    if (this.setup === null || !this.container().running) {
      this.setup = this.setUp().catch((error: unknown) => {
        this.setup = null;
        throw error;
      });
    }
    return this.setup;
  }

  private async setUp(): Promise<string[]> {
    const container = this.container();
    const starting = !container.running;
    if (starting) {
      container.start({
        image: container.images.box as string,
        instance: INSTANCE,
        enableInternet: false,
        env: { PATH: BOX_ENV.PATH as string },
      });
    }
    try {
      await container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);
      // The backup route is registered before the catch-all takes every host.
      await this.backups().intercept();
      const outbound = (this.ctx.exports as unknown as { Outbound: LoopbackExport }).Outbound({
        props: {},
      });
      await container.interceptAllOutboundHttp(outbound);
      await container.interceptOutboundHttps('*', outbound);
      if (!starting) return [];
      await this.waitReady();
      return await this.restore();
    } catch (error) {
      await container.destroy();
      throw error;
    }
  }

  private async waitReady(): Promise<void> {
    const deadline = Date.now() + READY_DEADLINE_MS;
    let last: unknown;
    while (Date.now() < deadline) {
      try {
        const probe = await this.container().exec(['true'], { user: BOX_USER });
        if ((await probe.output()).exitCode === 0) return;
      } catch (error) {
        last = error;
      }
      await scheduler.wait(READY_PAUSE_MS);
    }
    throw new Error(
      `The box did not run a command within ${READY_DEADLINE_MS} ms: ${String(last)}`,
    );
  }

  private async ledger(): Promise<DirectoryBackupRecord[]> {
    return (await this.ctx.storage.get<DirectoryBackupRecord[]>(STORAGE_BACKUPS)) ?? [];
  }

  // Puts the latest backup of each directory back. A failure is the caller's:
  // the work did not come back, and must not be reported as if it had.
  private restore(): Promise<string[]> {
    return this.serially(async () => {
      const restored: string[] = [];
      for (const record of await this.ledger()) {
        await this.backups().restore(record);
        restored.push(record.dir);
      }
      return restored;
    });
  }

  // Saves each directory, then deletes the objects the new ones replace.
  private save(): Promise<DirectoryBackupRecord[]> {
    return this.serially(async () => {
      const before = await this.ledger();
      const saved: DirectoryBackupRecord[] = [];
      for (const dir of BACKUP_DIRS) {
        try {
          saved.push(await this.backups().backup({ dir }));
        } catch (error) {
          if (isMissingDirectory(error)) continue;
          throw error;
        }
      }
      const kept = before.filter((old) => !saved.some((s) => s.dir === old.dir));
      await this.ctx.storage.put(STORAGE_BACKUPS, [...kept, ...saved]);
      for (const old of before) {
        if (!kept.includes(old)) await this.backups().delete(old);
      }
      return saved;
    });
  }

  private async run(
    argv: readonly string[],
    env: Record<string, string>,
    timeoutMs: number,
  ): Promise<CloudExecAnswer> {
    const process = await this.container().exec([...argv], {
      cwd: BOX_HOME,
      env: this.execEnv(env),
      user: BOX_USER,
    });
    // A wait's own timeout ends only the wait, so the process is killed.
    const timer = setTimeout(() => process.kill(9), timeoutMs);
    try {
      const output = await process.output();
      const decoder = new TextDecoder();
      return {
        stdout: decoder.decode(output.stdout),
        stderr: decoder.decode(output.stderr),
        code: output.exitCode,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  private async arm(): Promise<void> {
    if ((await this.ctx.storage.getAlarm()) === null) {
      await this.ctx.storage.setAlarm(Date.now() + ALARM_INTERVAL_MS);
    }
  }

  private async note(entry: AlarmEntry): Promise<void> {
    const log = (await this.ctx.storage.get<AlarmEntry[]>(STORAGE_ALARM_LOG)) ?? [];
    await this.ctx.storage.put(STORAGE_ALARM_LOG, [...log, entry].slice(-ALARM_LOG_KEPT));
  }

  async start(): Promise<StartReport> {
    const began = Date.now();
    const started = !this.container().running;
    const restored = await this.ensureSetUp();
    return { started, readyMs: Date.now() - began, restored: started ? restored : [] };
  }

  async exec(request: CloudExecRequest): Promise<CloudExecAnswer> {
    await this.ensureSetUp();
    await this.arm();
    return await this.run(request.argv, request.env, request.timeoutMs);
  }

  // Saves the box, then stops its container. A stopped box is left stopped:
  // starting it to save would back up the bare image.
  async stop(): Promise<{ ran: boolean; saved: DirectoryBackupRecord[] }> {
    if (!this.container().running) return { ran: false, saved: [] };
    await this.ensureSetUp();
    const saved = await this.save();
    await this.container().destroy();
    return { ran: true, saved };
  }

  // Stops the container with no backup: what a crash or a platform restart
  // does to a box. The backups and this object's records stay.
  async destroy(): Promise<{ wasRunning: boolean }> {
    const wasRunning = this.container().running;
    if (wasRunning) await this.container().destroy();
    return { wasRunning };
  }

  async state(): Promise<BoxState> {
    return {
      running: this.ctx.container?.running ?? false,
      alarmAt: await this.ctx.storage.getAlarm(),
      backups: await this.ledger(),
      alarmLog: (await this.ctx.storage.get<AlarmEntry[]>(STORAGE_ALARM_LOG)) ?? [],
    };
  }

  // Every minute while the box runs: re-arm while a turn is open, otherwise
  // back up and let the inactivity timeout stop the box. A box that already
  // stopped is not started.
  override async alarm(): Promise<void> {
    if (this.ctx.container === undefined || !this.ctx.container.running) {
      await this.note({ at: Date.now(), decision: 'stopped', detail: 'the box was not running' });
      return;
    }
    await this.ensureSetUp();
    let status: CloudExecAnswer;
    try {
      status = await this.run(['umbel', 'status', '--json'], {}, STATUS_TIMEOUT_MS);
    } catch (error) {
      status = { stdout: '', stderr: String(error), code: -1 };
    }
    const decision = keepAwake(status);
    if (decision.awake) {
      await this.ctx.storage.setAlarm(Date.now() + ALARM_INTERVAL_MS);
      await this.note({ at: Date.now(), decision: 'awake', detail: decision.busy.join(',') });
      return;
    }
    const saved = await this.save();
    const bytes = saved.reduce((sum, r) => sum + r.size, 0);
    await this.note({
      at: Date.now(),
      decision: 'slept',
      detail: `${decision.why}; saved ${saved.length} directories, ${bytes} bytes`,
    });
  }
}
