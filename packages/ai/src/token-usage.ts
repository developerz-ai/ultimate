// Single responsibility: the arithmetic on `TokenUsage` — one sum for a run's turns, a bill and a
// handle — and the one thing a sum of numbers cannot carry: which cache counters nobody stated. A
// provider that says nothing about its cache reads as `0`, exactly as one that says "no hit" does,
// so the name of every counter left out travels beside the numbers.

import type { CacheCounter, TokenUsage } from './provider';

const CACHE_COUNTERS: readonly CacheCounter[] = ['cacheReadTokens', 'cacheWriteTokens'];

const COUNTERS = ['inputTokens', 'outputTokens', ...CACHE_COUNTERS] as const;

export type TokenCounts = Omit<TokenUsage, 'unreported'>;

/** `counts`, naming the cache counters `stated` does not hold — or as they are when it holds both. */
export function usageStating(counts: TokenCounts, stated: ReadonlySet<CacheCounter>): TokenUsage {
  const unreported = CACHE_COUNTERS.filter((counter) => !stated.has(counter));
  return unreported.length === 0 ? counts : { ...counts, unreported };
}

/** Usage this package ESTIMATED: a provider said nothing, its cache included. */
export const estimatedCounts = (counts: TokenCounts): TokenUsage => usageStating(counts, new Set());

/** Two usages as one. A counter either half left out stays named: the sum is then a floor. */
export function addTokens(a: TokenUsage, b: TokenUsage): TokenUsage {
  const left = new Set([...(a.unreported ?? []), ...(b.unreported ?? [])]);
  return usageStating(
    {
      inputTokens: a.inputTokens + b.inputTokens,
      outputTokens: a.outputTokens + b.outputTokens,
      cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
      cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
    },
    new Set(CACHE_COUNTERS.filter((counter) => !left.has(counter))),
  );
}

/**
 * Usage out of data an app stored — a handle, an error's `meta.billed` — or `undefined` when one of
 * the four is not a count. A name in `unreported` this build does not know is dropped.
 */
export function readTokens(raw: unknown): TokenUsage | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const [input, output, read, write] = COUNTERS.map((key) => countOf(record[key]));
  if (input === undefined || output === undefined || read === undefined || write === undefined) {
    return undefined;
  }
  const left = namedIn(record);
  return usageStating(
    { inputTokens: input, outputTokens: output, cacheReadTokens: read, cacheWriteTokens: write },
    new Set(CACHE_COUNTERS.filter((counter) => !left.includes(counter))),
  );
}

/** `unreported` as it was stored, or nothing: a note about the counts never costs a reader them. */
function namedIn(record: Record<string, unknown>): readonly unknown[] {
  try {
    const named = record['unreported'];
    return Array.isArray(named) ? named : [];
  } catch {
    return [];
  }
}

const countOf = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
