// What an operation's 200 holds beyond its published schema. A reader is written against the body,
// so each of these moves it as surely as a member does, and no schema says any of them.

import { isJsonObject } from '@ultimat3/core';
import type { QueryFact } from './schema';

/**
 * What a query's fact says of its answer beside `rows`. `records` is whether the body is
 * `{ data, records }`: an entity row stands somewhere in the answer (`@ultimat3/entity`'s
 * `hasEntityRows`, what both HTTP projections decide by). It is written on every action and query,
 * `false` included: a file with no `records` is from before 33.3.0, and says nothing of the other
 * two either (`diff-answer.ts`).
 */
export type ReadAnswer = Pick<QueryFact, 'records' | 'single' | 'rows'>;

/**
 * A row as a file from before these facts holds it: with no word on which of its texts are
 * instants, nor on what a record holds. A member may be NAMED as either keyword is, and stays.
 */
export function withoutInstants(row: unknown): unknown {
  if (Array.isArray(row)) return row.map(withoutInstants);
  if (!isJsonObject(row)) return row;
  const { format: _instant, additionalProperties: _held, ...structure } = row;
  return Object.fromEntries(
    Object.entries(structure).map(([key, value]) => [
      key,
      key === 'properties' && isJsonObject(value)
        ? Object.fromEntries(
            Object.entries(value).map(([name, member]) => [name, withoutInstants(member)]),
          )
        : withoutInstants(value),
    ]),
  );
}
