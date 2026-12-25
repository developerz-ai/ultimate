// The template an acquire is about to use, there and marked as in use (#1886). Called under its lock.

import type { SqlRunner } from './template-db';
import {
  identifier,
  isTemplateName,
  literal,
  MARKED_COLUMNS,
  markSql,
  readMark,
} from './template-db-mark';

/** A run may still be going: `x clean` leaves these, and one worker of it has looked for old ones. */
export const TEMPLATE_RECENT_MS = 10 * 60 * 1000;

const foundSql = (
  template: string,
): string => `SELECT ${MARKED_COLUMNS}, d.datconnlimit = -2 AS half_dropped
  FROM pg_database d WHERE d.datname = ${literal(template)}`;

/**
 * Have `template` there and marked. `create` answers whether it made it. Answers whether this is its
 * first use in a while: the first acquire of a run, which has the old ones to look for, or the one
 * that has just added a template to them.
 */
export async function claimTemplate(
  session: SqlRunner,
  template: string,
  create: () => Promise<boolean>,
): Promise<boolean> {
  const created = await create();
  if (!isTemplateName(template)) return false;
  // A server that shows no catalog or no identity, or takes no comment, keeps its templates as
  // before: no reason to fail a test run.
  const find = async () => (await session.query?.(foundSql(template)).catch(() => []))?.[0];
  let found = await find();
  if (found === undefined) return false;
  const mark = created ? undefined : readMark(found);
  if (!created && mark === undefined) return false;
  if (found['half_dropped'] === true) {
    // A DROP somebody cut off: nobody can connect to it, and to be dropped is all it still takes.
    await session.exec(`DROP DATABASE IF EXISTS ${identifier(template)}`);
    await create();
    found = await find();
  }
  const field = (name: string): string => String(found?.[name]);
  const used = field('now');
  await session
    .exec(markSql({ name: template, oid: field('oid'), server: field('server'), used }))
    .catch(() => undefined);
  return Math.abs(Date.parse(used) - (mark?.usedMs ?? 0)) >= TEMPLATE_RECENT_MS;
}
