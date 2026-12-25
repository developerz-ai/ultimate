// A read's declared row as the manifest writes it: the structure its OpenAPI operation and MCP tool
// publish, and beside it the two things its typed client reads that structure leaves out: which
// texts are instants, and what a record holds. `schema-answer.ts` takes both off again.

import { isJsonObject } from '@ultimat3/core';
import { hasEntityRows } from '@ultimat3/entity';
import { getQuery } from '@ultimat3/query';
import { toJsonSchema, toWireOutputSchema } from '@ultimat3/schema';
import type { JsonValue } from './schema';
import type { ReadAnswer } from './schema-answer';

type Node = Readonly<Record<string, unknown>>;

/** What `toWireOutputSchema` keeps of a node. Of a record it keeps `type: 'object'`, no more. */
const STRUCTURE: ReadonlySet<string> = new Set([
  'type',
  'title',
  'description',
  'properties',
  'required',
  'items',
  'enum',
  'const',
  'anyOf',
]);
const structureOf = (node: Node): Node =>
  Object.fromEntries(Object.entries(node).filter(([key]) => STRUCTURE.has(key)));

/**
 * `row` with `format: 'date-time'` wherever `full` has it. The typed client hands such a text over
 * as a `Date` (`x-ultimate-dates`), so one that joins or leaves is a change to its reader; every
 * other `format`, bound and pattern is a promise nothing keeps for a row, and stays out. What a
 * record holds is not in `row`, so it is read off `full` from there down (`held`), by the same rule.
 */
function withInstants(row: unknown, full: unknown, held = false): unknown {
  if (!isJsonObject(row) || !isJsonObject(full)) return row;
  const under = (key: string): Node => {
    const [mine, theirs] = [row[key], full[key]];
    if (mine === undefined) return {};
    if (Array.isArray(mine) && Array.isArray(theirs)) {
      return { [key]: mine.map((arm, at) => withInstants(arm, theirs[at], held)) };
    }
    return { [key]: withInstants(mine, theirs, held) };
  };
  const [members, theirs] = [row['properties'], full['properties']];
  const values = full['additionalProperties'];
  return {
    ...(held ? structureOf(row) : row),
    ...(full['format'] === 'date-time' ? { format: 'date-time' } : {}),
    ...under('items'),
    ...under('anyOf'),
    ...(isJsonObject(members) && isJsonObject(theirs)
      ? {
          properties: Object.fromEntries(
            Object.entries(members).map(([name, member]) => [
              name,
              withInstants(member, theirs[name], held),
            ]),
          ),
        }
      : {}),
    ...(isJsonObject(values) ? { additionalProperties: withInstants(values, values, true) } : {}),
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
