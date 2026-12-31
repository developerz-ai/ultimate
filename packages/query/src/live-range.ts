// Single responsibility: say, once per query, relation and column, that a LIVE read compares a text column with
// `gt`/`gte`/`lt`/`lte`. Postgres answers by the column's collation, the matcher and a subscriber's
// scope by code point: what `live-collation.ts` refuses of an order key. Said, not refused: a refusal
// of a read that answered until now waits for a major.

import { logger } from '@ultimat3/core';
import { collatedText, collateFix } from './live-collation';
import type { Filter, FilterOp } from './shape';
import { isNull } from './shape';

/** The log message this writes: a subscriber matches `log.record`'s `message` against it. */
export const LIVE_RANGE_COLLATION = 'query.live.range_collation';

const RANGES: ReadonlySet<FilterOp> = new Set<FilterOp>(['>', '>=', '<', '<=']);

/**
 * Judged already, per query, relation and column, whatever the verdict: a subscriber is asked again on
 * every change. The names are the app's own declarations, so no row decides how long this gets.
 */
const judged = new Set<string>();

/** Test seam: every fact is said again. */
export const resetLiveRangeWarnings = (): void => {
  judged.clear();
};

/**
 * Said in every environment, as the other lines about a scope are: a scope is a function of the actor,
 * and whoever tries the screen in development may be the admin whose scope compares nothing.
 */
export function warnLiveTextRange(
  query: string,
  relation: string,
  filters: readonly Filter[],
): void {
  for (const { column, op, value } of filters) {
    // `col > NULL` is no row in either reader.
    if (!RANGES.has(op) || isNull(value)) continue;
    const key = `${query} ${relation}.${column}`;
    if (judged.has(key)) continue;
    judged.add(key);
    const text = collatedText(relation, column);
    if (text === undefined) continue;
    logger.warn(LIVE_RANGE_COLLATION, {
      query,
      entity: relation,
      column,
      cause: `live query "${query}", or the scope of its policy, compares the text column ${relation}.${column} with ${op}, which Postgres answers by its collation and the live matcher by code point ("apple" < "Banana" there, after it here), so a changed row can be shown that the next read leaves out, or left out until that read`,
      fix: text.collatable
        ? collateFix(relation, text)
        : `{ column: '${column}', op: 'in', value: ['<value>'] }   # in live query "${query}" or its scope: name the values, which both read alike, or compare a number or a timestamp`,
    });
  }
}
