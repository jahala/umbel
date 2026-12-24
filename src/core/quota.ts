import { num, obj, parseObject, str } from './json.ts';

// ---------------------------------------------------------------------------
// quota — subscription rate-limit usage, parsed from claude's statusLine payload
// ---------------------------------------------------------------------------
//
// A worker that runs into its subscription limit is alive, has not fired stop,
// and blocks on a dialog — indistinguishable from a worker that is merely
// thinking until the wait deadline. Knowing the usage BEFORE dispatch lets a
// caller re-cast the work to another provider instead of losing it.
//
// The numbers come from claude's statusLine JSON (`rate_limits`), not from
// scraping the pane: the pane line is presentational and changes between
// releases, which is exactly how the startup-dialog matcher rotted. Claude
// documents the shape as `.rate_limits.five_hour.used_percentage`.
//
// `rate_limits` is present only while the API reports it, so absence is the
// normal case and means "no limit pressure reported", not an error.

export interface Quota {
  // Percent of the 5-hour session limit consumed, when reported.
  fiveHourPct?: number;
  // Percent of the 7-day limit consumed, when reported.
  sevenDayPct?: number;
  // ISO timestamp the soonest reported window resets, when reported.
  resetsAt?: string;
}

// Claude sends resets_at as epoch seconds; the string form is kept for a
// provider that sends an ISO timestamp instead. Quota.resetsAt is always ISO.
function resetsAtOf(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  const date = new Date(value * 1000);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

interface LimitWindow {
  pct?: number;
  resetsAt?: string;
}

function windowOf(value: unknown): LimitWindow {
  const window = obj(value);
  return { pct: num(window.used_percentage), resetsAt: resetsAtOf(window.resets_at) };
}

const isReported = (window: LimitWindow): boolean =>
  window.pct !== undefined || window.resetsAt !== undefined;

// The model claude names in the same statusLine payload. `model.id` is the full
// identifier (`claude-opus-5-5`), `display_name` the short label the pane shows
// (`Opus`); the id tells two versions apart, so it wins (umbel#69).
export function parseStatuslineModel(content: string): string | undefined {
  const model = obj(parseObject(content)?.model);
  return str(model.id) || str(model.display_name) || undefined;
}

// Null for a payload that reports no limit, malformed ones included.
export function parseQuota(content: string): Quota | null {
  const limits = obj(parseObject(content)?.rate_limits);
  const fiveHour = windowOf(limits.five_hour);
  const sevenDay = windowOf(limits.seven_day);
  if (!isReported(fiveHour) && !isReported(sevenDay)) return null;

  // The sooner reset is the one that will stop the worker.
  const [resetsAt] = [fiveHour.resetsAt, sevenDay.resetsAt].filter((at) => at !== undefined).sort();
  return { fiveHourPct: fiveHour.pct, sevenDayPct: sevenDay.pct, resetsAt };
}
