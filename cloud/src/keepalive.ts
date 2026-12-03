import { z } from 'zod';
import { answerOf, type HostRun } from '../../src/core/host.ts';

// ---------------------------------------------------------------------------
// The alarm's decision: keep the box awake, or back it up and let it sleep
// ---------------------------------------------------------------------------
//
// The box runs `umbel status --json` every minute. While any worker is busy (a
// turn is open), the alarm re-arms, and its own request keeps the container
// past the inactivity timeout, with no client connected. Otherwise the box is
// backed up and left to stop. A status that cannot be read lets the box sleep,
// with the reason logged: a broken umbel must not bill forever.

const StatusSchema = z.array(z.object({ name: z.string(), state: z.string() }).passthrough());

export type KeepAwake = { awake: true; busy: string[] } | { awake: false; why: string };

// PURE.
export function keepAwake(run: HostRun): KeepAwake {
  let json: unknown;
  try {
    json = answerOf('box', run).json;
  } catch (err) {
    return { awake: false, why: `status unreadable: ${err instanceof Error ? err.message : err}` };
  }
  const entries = StatusSchema.safeParse(json);
  if (!entries.success) {
    return { awake: false, why: `status unreadable: ${JSON.stringify(json).slice(0, 200)}` };
  }
  const busy = entries.data.filter((e) => e.state === 'busy').map((e) => e.name);
  return busy.length > 0 ? { awake: true, busy } : { awake: false, why: 'no worker is busy' };
}
