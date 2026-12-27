// Single responsibility: the tenant policy each table was last given, and the schema lockdown last
// written, read off the migrations' own text: on which column, by which release, or by somebody's
// own hand. The `.snapshot.json` records only THAT a table has a policy, so one that is old, on
// another column or edited looked right.

import {
  CROSS_TENANT_SETTING,
  ROW_SECURITY_POLICY,
  SCHEMA_LOCKDOWN,
  SCHEMA_LOCKDOWN_SQL,
  TENANT_SETTING,
  tenantRule,
  tenantRuleClauses,
} from './row-security';
import { identifier } from './sql';
import { blockLabel, isWord, nameOf, pastComments, qualifiedNameAt, tokensOf } from './sql-tokens';
import { statementsOf } from './statement-split';

/** The rule a release of `x db gen` wrote. `today` is false for a text this release writes no more. */
export interface GeneratedTenantRule {
  readonly column: string;
  readonly type: string;
  readonly rule: string;
  readonly today: boolean;
}

export interface WrittenTenantPolicy {
  /** The migration holding the last statement about this table's policy. */
  readonly migration: string;
  /** What it wrote. Absent when no release did: an owner's own rule, which nothing may replace. */
  readonly generated?: GeneratedTenantRule | undefined;
}

type Rule = (column: string, type: string) => string;
const cross = `current_setting('${CROSS_TENANT_SETTING}', true) = 'on'`;
const tenantIs: Rule = (column, type) =>
  `${identifier(column).text} = nullif(current_setting('${TENANT_SETTING}', true), '')::${type}`;

/** Every text ever released, newest first: today's, then through 33.2, then through 31.49. */
const RELEASED: readonly Rule[] = [
  tenantRule,
  (column, type) => `(case when ${cross} then true else ${tenantIs(column, type)} end)`,
  (column, type) => `(${tenantIs(column, type)} or ${cross})`,
];

/** The verb of a statement about the policy, in any spelling Postgres takes, and the table it names. */
function aboutPolicy(
  statement: string,
): { readonly verb: string; readonly table: string } | undefined {
  const words = tokensOf(statement);
  const verb = ['create', 'alter', 'drop'].find((each) => isWord(words[0], each));
  if (verb === undefined || !isWord(words[1], 'policy')) return undefined;
  const at = isWord(words[2], 'if') ? 4 : 2;
  if (nameOf(words[at] ?? '') !== ROW_SECURITY_POLICY || !isWord(words[at + 1], 'on')) {
    return undefined;
  }
  const table = qualifiedNameAt(words, at + 2)?.name;
  return table === undefined ? undefined : { verb, table };
}

/** One statement on one line, its leading comments gone. */
const flat = (statement: string): string => pastComments(statement).replace(/\s+/g, ' ');

/** Rendered and compared whole, never matched loosely: one word more is somebody's own rule. */
function generatedBy(statement: string, table: string): GeneratedTenantRule | undefined {
  const column = / (?:else |using \()"([^"]+)" = /.exec(statement)?.[1];
  const type = /::([a-z][a-z0-9 ]*?)(?:\)| end\)| or )/.exec(statement)?.[1];
  if (column === undefined || type === undefined) return undefined;
  const head = `policy ${identifier(ROW_SECURITY_POLICY).text} on ${identifier(table).text} `;
  const at = RELEASED.findIndex((released) => {
    const clauses = `${head}${tenantRuleClauses(released(column, type))}`;
    return statement === `create ${clauses}` || statement === `alter ${clauses}`;
  });
  const rule = RELEASED[at]?.(column, type);
  return rule === undefined ? undefined : { column, type, rule, today: at === 0 };
}

/** Each table's policy as the last statement about it left it, in the migrations' apply order. */
export function tenantPoliciesIn(
  migrations: readonly { readonly id: string; readonly up: string }[],
): ReadonlyMap<string, WrittenTenantPolicy> {
  const written = new Map<string, WrittenTenantPolicy>();
  for (const { id, up } of migrations) {
    if (!up.toLowerCase().includes(ROW_SECURITY_POLICY)) continue;
    for (const statement of statementsOf(up).map(flat)) {
      const about = aboutPolicy(statement);
      if (about === undefined) continue;
      const { verb, table } = about;
      if (verb === 'drop') written.delete(table);
      else written.set(table, { migration: id, generated: generatedBy(statement, table) });
    }
  }
  return written;
}

/**
 * Whether the last lockdown of the schema in the migrations is this release's
 * (`SCHEMA_LOCKDOWN_SQL`), compared whole: an older text, or none, and `x db gen` writes it once.
 */
export function schemaLockedIn(migrations: readonly { readonly up: string }[]): boolean {
  let locked = false;
  for (const { up } of migrations) {
    if (!up.includes(`"${SCHEMA_LOCKDOWN}"`)) continue;
    for (const statement of statementsOf(up)) {
      if (blockLabel(statement) !== SCHEMA_LOCKDOWN) continue;
      locked = flat(`${statement.replace(/;\s*$/, '')};`) === flat(SCHEMA_LOCKDOWN_SQL);
    }
  }
  return locked;
}
