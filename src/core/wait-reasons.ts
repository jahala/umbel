// umbel's side of the runner contract in jahala/plotplot (contracts/runner.md):
// the reasons `wait` returns and the exit code each one carries. A conductor
// classifies a finished wait by the reason in this table, so both repositories
// test against the same pinned fixture (test/fixtures/contracts/pins.json). A
// new reason lands in the contract first, then here (umbel#84).

export const WAIT_REASONS = [
  'stop',
  'file',
  'pattern',
  'provider-error',
  'idle',
  'timeout',
  'dead',
  'input',
  'aborted',
] as const;

export type WaitReason = (typeof WAIT_REASONS)[number];

export const WAIT_EXIT_CODES: Record<WaitReason, number> = {
  stop: 0,
  file: 0,
  pattern: 0,
  'provider-error': 122,
  idle: 123,
  timeout: 124,
  dead: 125,
  input: 126,
  aborted: 130,
};

// The reasons a wait ends with its condition met.
const MET = ['stop', 'file', 'pattern'] as const;
export type FailedWaitReason = Exclude<WaitReason, (typeof MET)[number]>;

export function isMet(reason: WaitReason): reason is (typeof MET)[number] {
  return (MET as readonly WaitReason[]).includes(reason);
}

// What each of the others says of the worker, for a sentence that names it.
export const WAIT_FAILURES: Record<FailedWaitReason, string> = {
  'provider-error': 'hit a provider error',
  idle: 'is idle',
  timeout: 'did not finish in time',
  dead: 'died before completing its turn',
  input: 'is waiting for input',
  aborted: 'was aborted',
};
