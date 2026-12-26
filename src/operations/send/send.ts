import type { Env } from '../../core/env.ts';
import { UmbelUsageError } from '../../core/errors.ts';
import { classifyNotification } from '../../core/notification.ts';
import { getProvider } from '../../core/providers/registry.ts';
import type { AgentProvider } from '../../core/providers/types.ts';
import type { Session } from '../../core/session.ts';
import { notificationStands, wantsAnswer } from '../../core/turn.ts';
import type { Deps } from '../deps.ts';
import { defaultDeps } from '../deps.ts';
import { readTurnMarks } from '../turn-marks.ts';
import { assertAlive, confirmTaken } from './confirm.ts';

export interface SendOpts {
  name: string;
  prompt: string;
  env?: Env;
  deps?: Partial<Deps>;
}

export interface SendResult {
  sinceMtime: number;
}

// Longer than a send takes to have its prompt taken, or to give up on that.
const OTHER_SEND_LIMIT_MS = 30_000;

// Types a prompt, or the answer to what the worker is asking, and returns once
// the worker has taken it.
export async function send(opts: SendOpts): Promise<SendResult> {
  const d = { ...defaultDeps, ...opts.deps };
  const env = opts.env ?? {};
  const { name, prompt } = opts;

  const meta = await d.fs.readMeta(name, env);
  const provider = getProvider(meta.provider);
  await assertAlive(d, name, env);
  // Typed now, a prompt could answer a startup dialog or be lost.
  if ((await d.claims.claimState('spawning', name, env)) !== undefined) {
    throw new UmbelUsageError(
      `${name} has not finished starting. If its spawn was interrupted, end it with umbel kill ${name} and spawn it again.`,
    );
  }

  // One prompt at a time. Two that were typed together arrived as one text, and
  // both sends reported that theirs was taken.
  const claim = await d.claims.waitForClaim('sending', name, OTHER_SEND_LIMIT_MS, env);
  if (claim === undefined) {
    throw new UmbelUsageError(`${name} is still being sent another prompt. Send this one again.`);
  }
  try {
    return await typeAndConfirm(d, meta, provider, prompt, env);
  } finally {
    await claim.release();
  }
}

async function typeAndConfirm(
  d: Deps,
  meta: Session,
  provider: AgentProvider,
  prompt: string,
  env: Env,
): Promise<SendResult> {
  const { name } = meta;
  // Read before typing, so only this prompt's turn can advance them.
  const marks = await readTurnMarks(name, d, env);
  const answering =
    notificationStands(marks) &&
    wantsAnswer(classifyNotification(await d.fs.readEvent(name, 'notification', env)).reason);
  const dialogKey = answering ? await optionKey(d, name, prompt, provider, env) : undefined;

  // A slash command (/clear, /compact, /model) is an instruction to the CLI, not
  // a prompt: it opens no turn.
  const isCliCommand = prompt.trimStart().startsWith('/');
  const typedAt = isCliCommand ? undefined : await d.fs.logSent(name, env);

  if (dialogKey !== undefined) {
    await d.tmux.sendKeys(name, [dialogKey], env);
  } else {
    await d.tmux.sendText(
      name,
      provider.stream?.encodePrompt(prompt) ?? prompt,
      { submitDelayMs: provider.submitDelayMs },
      env,
    );
    // An answer resumes the turn that asked and starts none of its own.
    const startsTurn = meta.turnStartEvent !== undefined && !isCliCommand && !answering;
    await confirmTaken(
      d,
      {
        name,
        prompt,
        provider,
        turnStarted: startsTurn
          ? async () => (await d.fs.eventMtime(name, 'turn-start', env)) > marks.turnStart
          : undefined,
      },
      env,
    );
  }
  if (typedAt !== undefined) await d.fs.markSent(name, typedAt, env);

  return { sinceMtime: marks.stop };
}

// A worker can report its question just before the dialog paints.
const DIALOG_PAINT_MS = 3000;
const DIALOG_POLL_MS = 100;

// The key that answers the worker's dialog of numbered options, or undefined
// when no such dialog is on the screen. The dialog acts on the digit alone. Any
// other text is refused: the dialog ignores it, and the Enter that follows it
// would take the highlighted option, so "no, don't" would approve the command.
async function optionKey(
  d: Deps,
  name: string,
  answer: string,
  provider: AgentProvider,
  env: Env,
): Promise<string | undefined> {
  if (provider.optionDialog === undefined) return undefined;
  const by = Date.now() + DIALOG_PAINT_MS;
  while (!provider.optionDialog.test(await d.tmux.capturePane(name, 0, env))) {
    if (Date.now() >= by) return undefined;
    await Bun.sleep(DIALOG_POLL_MS);
  }
  const key = answer.trim();
  if (/^\d$/.test(key)) return key;
  throw new UmbelUsageError(
    `${name} is showing a dialog of numbered options, so the answer must be one option's number. ` +
      `Read the options with umbel capture ${name}, then send the number.`,
  );
}
