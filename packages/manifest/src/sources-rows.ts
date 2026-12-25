// A read's declared row as the manifest writes it: the structure its OpenAPI operation and MCP tool
// publish, and beside it the one thing the typed client reads that structure leaves out.

import { isJsonObject } from '@ultimat3/core';
import { hasEntityRows } from '@ultimat3/entity';
import { getQuery } from '@ultimat3/query';
import { toJsonSchema, toWireOutputSchema } from '@ultimat3/schema';
import type { JsonValue } from './schema';
import type { ReadAnswer } from './schema-answer';

type Node = Readonly<Record<string, unknown>>;

/**
 * `row` with `format: 'date-time'` wherever `full` has it. The typed client hands such a text over
 * as a `Date` (`x-ultimate-dates`), so one that joins or leaves is a change to its reader; every
 * other `format`, bound and pattern is a promise nothing keeps for a row, and stays out.
 */
function withInstants(row: unknown, full: unknown): unknown {
  if (!isJsonObject(row) || !isJsonObject(full)) return row;
  const under = (key: string): Node => {
    const [mine, theirs] = [row[key], full[key]];
    if (mine === undefined) return {};
    if (Array.isArray(mine) && Array.isArray(theirs)) {
      return { [key]: mine.map((arm, at) => withInstants(arm, theirs[at])) };
    }
    return { [key]: withInstants(mine, theirs) };
  };
  const [members, theirs] = [row['properties'], full['properties']];
  return {
    ...row,
    ...(full['format'] === 'date-time' ? { format: 'date-time' } : {}),
    ...under('items'),
    ...under('anyOf'),
    ...(isJsonObject(members) && isJsonObject(theirs)
      ? {
          properties: Object.fromEntries(
            Object.entries(members).map(([name, member]) => [
              name,
              withInstants(member, theirs[name]),
            ]),
          ),
        }
      : {}),
  };
}

/** `rows` is absent when none is declared or it cannot be introspected: no fact to write. */
export function readAnswer(name: string): ReadAnswer {
  const read = getQuery(name);
  const row = toWireOutputSchema(read?.rows);
  return {
    records: read?.rows !== undefined && hasEntityRows(read.rows),
    ...(read?.single === true ? { single: true as const } : {}),
    ...(row === undefined
      ? {}
      : { rows: withInstants(row, toJsonSchema(read?.rows)) as JsonValue }),
  };
}
