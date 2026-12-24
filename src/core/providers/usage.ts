import type { Usage } from './types.ts';

type Tokens = Omit<Usage, 'model'>;

// One turn's usage from the records that make it up. A count no record carried
// stays absent, and a turn with no counts at all has no usage. PURE.
export function sumUsage(parts: readonly Tokens[], model?: string): Usage | undefined {
  const sum = (field: keyof Tokens): number | undefined => {
    const counts = parts.map((part) => part[field]).filter((count) => count !== undefined);
    return counts.length === 0 ? undefined : counts.reduce((total, count) => total + count, 0);
  };
  const tokens: Tokens = {
    inputTokens: sum('inputTokens'),
    outputTokens: sum('outputTokens'),
    cacheReadTokens: sum('cacheReadTokens'),
    cacheWriteTokens: sum('cacheWriteTokens'),
  };
  if (Object.values(tokens).every((count) => count === undefined)) return undefined;
  return { ...tokens, model };
}
