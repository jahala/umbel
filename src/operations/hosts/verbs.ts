import type { Env } from '../../core/env.ts';
import { UmbelUsageError } from '../../core/errors.ts';
import { LOCAL_HOST } from '../../core/host.ts';
import type { ActionManifest } from '../../core/providers/types.ts';
import { type Deps, defaultDeps } from '../deps.ts';
import { type SendOpts, type SendResult, send } from '../send/send.ts';
import { type ActionsOpts, actions, actionsManifest, describeActions } from '../views/actions.ts';
import { type CaptureOpts, type CaptureResult, capture } from '../views/capture.ts';
import { type DiffOpts, diff } from '../views/diff.ts';
import { type LogsOpts, logs } from '../views/logs.ts';
import { type ReadOpts, type ReadResult, read } from '../views/read.ts';
import { type StatusEntry, type StatusOpts, status } from '../views/status.ts';
import type { WaitResult } from '../wait/result.ts';
import { type WaitOpts, waitFor } from '../wait/wait.ts';
import {
  CaptureAnswer,
  call,
  ManifestAnswer,
  ReadAnswer,
  SendAnswer,
  StatusAnswer,
  TextAnswer,
} from './call.ts';
import { type RemoteTarget, remoteTargetOf } from './targets.ts';
import { remoteWait } from './wait.ts';

// The verbs on one named session, wherever it runs, with the options and the result
// of the local operation. A face asks verbsFor(name) and never branches on the host.
export interface SessionVerbs {
  // `local`, or the name of the host the session runs on.
  host: string;
  send(opts: SendOpts): Promise<SendResult>;
  wait(opts: WaitOpts): Promise<WaitResult>;
  read(opts: ReadOpts): Promise<ReadResult>;
  actionsManifest(opts: ActionsOpts): Promise<ActionManifest>;
  actions(opts: ActionsOpts): Promise<string>;
  diff(opts: DiffOpts): Promise<string>;
  capture(opts: CaptureOpts): Promise<CaptureResult>;
  logs(opts: LogsOpts): Promise<string>;
  status(opts: StatusOpts): Promise<StatusEntry[]>;
  // A person's terminal on the worker, until they leave it.
  attach(opts: { name: string; env: Env }): Promise<number>;
}

const LOCAL_VERBS: SessionVerbs = {
  host: LOCAL_HOST,
  send,
  wait: waitFor,
  read,
  actionsManifest,
  actions,
  diff,
  capture,
  logs,
  status,
  attach: ({ name, env }) => defaultDeps.tmux.attach(name, env),
};

export async function verbsFor(
  name: string,
  env: Env,
  deps?: Partial<Deps>,
): Promise<SessionVerbs> {
  const d = { ...defaultDeps, ...deps };
  const target = await remoteTargetOf(name, env, d);
  return target === undefined ? LOCAL_VERBS : remoteVerbs(target, d);
}

function remoteVerbs(t: RemoteTarget, d: Deps): SessionVerbs {
  const text = async (verb: string, ...flags: string[]): Promise<string> =>
    (await call<{ text: string }>(d, t.host, [verb, t.session, ...flags], TextAnswer)).text;
  const manifest = (): Promise<ActionManifest> =>
    call(d, t.host, ['actions', t.session], ManifestAnswer);
  return {
    host: t.host.name,
    send: ({ prompt }) => call(d, t.host, ['send', t.session, '-'], SendAnswer, { input: prompt }),
    wait: (opts) => remoteWait(t, opts),
    read: () => call(d, t.host, ['read', t.session], ReadAnswer),
    actionsManifest: manifest,
    actions: () => describeActions(manifest),
    diff: ({ from, to }) => text('diff', ...flag('from', from), ...flag('to', to)),
    capture: ({ lines }) =>
      call(d, t.host, ['capture', t.session, ...flag('lines', lines)], CaptureAnswer),
    logs: () => text('logs'),
    status: () => call(d, t.host, ['status', t.session], StatusAnswer),
    attach: async () => {
      throw new UmbelUsageError(
        `attach: ${t.name} runs on host '${t.host.name}', and attach reaches local workers only. ` +
          `Watch it with umbel capture ${t.name}.`,
      );
    },
  };
}

const flag = (name: string, value: number | undefined): string[] =>
  value === undefined ? [] : [`--${name}=${value}`];
