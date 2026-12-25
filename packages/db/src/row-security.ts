// Single responsibility: the SQL of the database's own tenant guard — enable and FORCE row level
// security on a tenant table, one policy reading the transaction-local `x.tenant` / `x.cross`, its
// renewal, and the drop. Pure text: the generator emits it, the drift repair pastes it, the live
// test runs it.

import { identifierUnsafe } from './errors';
import { identifier } from './sql';

/** The one policy name, the same on every table: a policy name is unique per table. */
export const ROW_SECURITY_POLICY = 'ultimate_tenant';
/** The settings `setLocal` writes and the policy reads. Never set at session level. */
export const TENANT_SETTING = 'x.tenant';
export const CROSS_TENANT_SETTING = 'x.cross';

/**
 * A Postgres type name as an entity column records it (`uuid`, `text`, `bigint`, `integer`). A
 * closed shape, re-derived rather than spliced: `create policy` takes no parameter, so a type
 * reaching it is text, and anything but a plain (optionally spaced) word is refused upstream.
 */
const TYPE = /^[a-z][a-z0-9 ]*$/;

/**
 * Unset is `''` (a `set_config` local value reads back as `''` once its transaction ends) and
 * `nullif` turns it into NULL, so an unset tenant matches NO row: fail closed, never open. An unset
 * cross switch reads NULL on a connection that never set it, and `''` on a pooled one whose earlier
 * transaction set it locally; neither is `'on'`, so in both the `else` — the tenant — decides.
 *
 * A `case`, never `tenant or cross`, and the two read the same rows. The difference is the PLAN:
 * the planner multiplies an `or` of two guessed selectivities (~5% together) into every row
 * estimate, so a tenant's 2,500-row keyset page read as ~140 rows and was answered by a bitmap scan
 * and a sort instead of the ordered index scan its `(org_id, …)` index exists for. A `case` is
 * estimated at one half, which keeps that scan (`row-security-plan-shape.test.ts`).
 *
 * Each setting is a scalar subquery, which Postgres runs once per statement (an InitPlan). Bare,
 * `current_setting` was called again for every row judged, and so was the cast: about five times
 * the work on a statement over a few thousand rows. So a statement has ONE tenant, the one set when
 * it judges its first row, and a change made while it runs reaches the next statement only. That
 * cuts both ways: a tenant set half way in lets nothing in, and a cursor opened under `x.cross`
 * reads on across tenants after the switch is off (`row-security-escape.live.test.ts`).
 */
export function tenantRule(column: string, type: string): string {
  if (!TYPE.test(type)) throw identifierUnsafe(type);
  return (
    `(case when (select current_setting('${CROSS_TENANT_SETTING}', true)) = 'on' then true` +
    ` else ${identifier(column).text} = (select nullif(current_setting('${TENANT_SETTING}', true), '')::${type}) end)`
  );
}

/** What the policy may see and what it may write, the same rule: `create` and `alter` alike. */
export const tenantRuleClauses = (rule: string): string => `using ${rule} with check ${rule}`;

const policyOn = (table: string): string =>
  `policy ${identifier(ROW_SECURITY_POLICY).text} on ${identifier(table).text}`;

/** The policy under a rule already rendered: today's (`tenantRule`), or the text a release wrote. */
export const createTenantPolicySql = (table: string, rule: string): string =>
  `create ${policyOn(table)} ${tenantRuleClauses(rule)};`;

/** `if exists`: a database where the policy was already dropped by hand must not fail. */
export const dropTenantPolicySql = (table: string): string =>
  `drop policy if exists ${identifier(ROW_SECURITY_POLICY).text} on ${identifier(table).text};`;

/**
 * `enable` + `force` (an owner is exempt unless forced) + the policy, `using` for what a statement
 * may see and `with check` for what it may write: an insert naming another tenant is refused.
 */
export function enableRowSecuritySql(
  table: string,
  column: string,
  type: string,
): readonly string[] {
  const name = identifier(table).text;
  return [
    `alter table ${name} enable row level security;`,
    `alter table ${name} force row level security;`,
    createTenantPolicySql(table, tenantRule(column, type)),
  ];
}

/**
 * Today's text on a table that already has the policy: replaced whole in one statement, so there is
 * no moment without a policy, and safe to send twice. A statement whose tenant does not change while
 * it runs, which is every statement the framework sends, sees the same rows under either text.
 */
export const renewRowSecuritySql = (table: string, column: string, type: string): string =>
  `alter ${policyOn(table)} ${tenantRuleClauses(tenantRule(column, type))};`;

/** The revert of `enableRowSecuritySql`. */
export function dropRowSecuritySql(table: string): readonly string[] {
  const name = identifier(table).text;
  return [
    dropTenantPolicySql(table),
    `alter table ${name} no force row level security;`,
    `alter table ${name} disable row level security;`,
  ];
}
