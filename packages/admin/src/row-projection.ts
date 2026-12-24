// What of a row leaves the admin. ONE answer for every way out — an MCP result, an action's answer,
// a label, a cursor, a refusal, the audit log: a `sensitive` column is a mark, a `hidden` or sealed
// one is not there, and what is left is what a screen draws.

import { REDACTED } from '@ultimat3/core';
import type { AdminRow } from './registry';
import type { AdminResource } from './resource';
import type { ValidationIssue } from './validate';

type Shown = Pick<AdminResource, 'fields' | 'secretFields' | 'entity'>;

const readable = (resource: Pick<AdminResource, 'fields'>): ReadonlySet<string> =>
  new Set(resource.fields.filter((field) => !field.sensitive).map((field) => field.name));

/**
 * The columns whose value is never shown: `sensitive`, `hidden`, sealed — read off the ENTITY's
 * columns, not off the resource's field list, because a hidden column is not in that list and is
 * the one that must not be missed.
 */
export function maskedFieldsOf(resource: Shown): ReadonlySet<string> {
  const open = readable(resource);
  return new Set(
    [
      ...Object.keys(resource.entity.$columns),
      ...[...resource.fields, ...resource.secretFields].map((field) => field.name),
    ].filter((name) => !open.has(name)),
  );
}

/** The properties of these rows a diff may not hold the value of: every one no shown field is. */
export function maskedInDiff(
  resource: Pick<AdminResource, 'fields'>,
  rows: readonly (AdminRow | null)[],
): readonly string[] {
  const open = readable(resource);
  return rows.flatMap((row) => Object.keys(row ?? {})).filter((name) => !open.has(name));
}

/**
 * A stored row as a caller reads it: the resource's own fields and nothing else, a `sensitive` one
 * as a mark whatever it holds — null included. The key stays in every case: it is the row's address,
 * which each tool takes and each screen links by.
 */
export function shownRow(resource: AdminResource, row: AdminRow): AdminRow {
  const out: Record<string, unknown> = {};
  for (const field of resource.fields) {
    if (Object.hasOwn(row, field.name))
      out[field.name] = field.sensitive ? REDACTED : row[field.name];
  }
  if (Object.hasOwn(row, resource.idField)) out[resource.idField] = row[resource.idField];
  return out;
}

/** What a caller is told about a column they are not shown: its name, and that it is at fault. */
const MASKED_ISSUE = {
  message: 'the value this column holds does not pass its own schema',
  messageKey: 'admin.error.invalid-input',
} as const;

/**
 * The schema's issues as a caller reads them. A schema may quote the value it refuses, and an
 * update is judged over the WHOLE row, so a refusal of a hidden column's stored value reached the
 * operator with the value in it. An entity's issue names no path, so the column at fault is found by
 * asking the masked columns themselves; what it said is then replaced by which column said it.
 */
export function shownIssues(
  resource: AdminResource,
  issues: readonly ValidationIssue[],
  candidate: AdminRow,
): readonly ValidationIssue[] {
  const masked = maskedFieldsOf(resource);
  const refused = [...masked].filter((name) => refuses(resource, name, candidate[name]));
  return issues.flatMap((issue): readonly ValidationIssue[] => {
    const column = issue.path.split('.')[0] ?? '';
    if (issue.messageKey !== undefined) return [issue];
    if (masked.has(column)) return [{ path: column, ...MASKED_ISSUE }];
    if (issue.path !== '' || refused.length === 0) return [issue];
    return refused.map((name) => ({ path: name, ...MASKED_ISSUE }));
  });
}

/** Whether a column's own guard refuses the value it is handed. An unset one is not asked. */
function refuses(resource: AdminResource, name: string, value: unknown): boolean {
  if (value === undefined || value === null) return false;
  const columns = resource.entity.$columns;
  const parse = Object.hasOwn(columns, name) ? columns[name]?.$parse : undefined;
  if (parse === undefined) return false;
  try {
    parse(value);
    return false;
  } catch {
    // The verdict is the whole answer: what was thrown is the text this function keeps out.
    return true;
  }
}
