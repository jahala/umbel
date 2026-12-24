import { UmbelUsageError } from './errors.ts';

const UNIT_MS: Readonly<Record<string, number>> = {
  ms: 1,
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

// PURE. '500ms', '30s', '5m', '1.5h', '30d' as milliseconds.
export function parseDuration(text: string): number {
  const [, value, unit] = text.match(/^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/) ?? [];
  const scale = UNIT_MS[unit ?? ''];
  if (value === undefined || scale === undefined) {
    throw new UmbelUsageError(
      `Invalid duration '${text}'. Use e.g. '5m', '30s', '1h', '30d', '500ms'.`,
    );
  }
  return Number.parseFloat(value) * scale;
}
