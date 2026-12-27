// Single responsibility: what `x db gen` emits when `database.rowSecurity` flips — the policy on
// every tenant table, both directions, on the precedent of `generate-append-only.ts`. Pure over
// its inputs: which tables declare a tenant, and which already carry a recorded policy.

import type { ConcurrentPlan } from './concurrent-plan';
import type { Plan } from './foreign-key-plan';
import {
  createTenantPolicySql,
  dropRowSecuritySql,
  dropTenantPolicySql,
  enableRowSecuritySql,
  ROW_SECURITY_POLICY,
  renewRowSecuritySql,
  SCHEMA_LOCKDOWN_SQL,
  tenantRule,
} from './row-security';
import type { WrittenTenantPolicy } from './row-security-written';
import { identifier } from './sql';
import type { UnrenderedDeclaration } from './unrendered';

/** A table declaring `tenant:`, its tenant column's physical name, and that column's SQL type. */
export interface TenantTable {
  readonly table: string;
  readonly column: string;
  readonly type: string;
}

export interface RowSecurityPlanInput {
  /** `database.rowSecurity`. Off removes every recorded policy; on adds every missing one. */
  readonly enabled: boolean;
  readonly tenantTables: readonly TenantTable[];
  /** Tables the latest snapshot records as carrying the policy. */
  readonly recorded: ReadonlySet<string>;
  /** What the migrations wrote as each table's policy; a table absent here is left as it is. */
  readonly written: ReadonlyMap<string, WrittenTenantPolicy>;
  /** The migrations hold this release's lockdown of the schema already. */
  readonly locked?: boolean | undefined;
  /** The migrator role the app role's grants are issued from, or none (grants left to the operator). */
  readonly appRole?: string | undefined;
}

/**
 * Up: enable, force, policy, and the app role's grants on each table that should carry one and is
 * not recorded; drop each recorded one that should not. Down reverses each. A table created in the
 * same migration needs no `down` of its own — its `down` is `drop table`, and this runs after it.
 * `x_*` tables declare no tenant and so are never here.
 */
export function rowSecurityPlan(plan: Plan, input: RowSecurityPlanInput): void {
  const wanted = new Set(input.enabled ? input.tenantTables.map((entry) => entry.table) : []);
  for (const entry of input.tenantTables) {
    if (!wanted.has(entry.table) || input.recorded.has(entry.table)) continue;
    plan.up.push(...enableRowSecuritySql(entry.table, entry.column, entry.type));
    if (input.appRole !== undefined) {
      plan.up.push(
        `grant select, insert, update, delete on ${identifier(entry.table).text} to ${identifier(input.appRole).text};`,
      );
    }
    // `down` is reversed whole, so these run drop-policy first.
    plan.down.push(...[...dropRowSecuritySql(entry.table)].reverse());
  }
  for (const table of [...input.recorded].sort()) {
    if (wanted.has(table)) continue;
    const entry = input.tenantTables.find((candidate) => candidate.table === table);
    plan.up.push(...dropRowSecuritySql(table));
    if (entry !== undefined) {
      plan.down.push(...[...enableRowSecuritySql(entry.table, entry.column, entry.type)].reverse());
    }
  }
}

/**
 * The lockdown of the schema, once, ahead of every statement whose names are looked up there. Only
 * an app whose tables carry a policy: without one the migrator's rights are nobody's way around it.
 * No reversal: rolling back a release is no reason to let every role create there again.
 */
export const schemaLockdown = (input: RowSecurityPlanInput): readonly string[] =>
  input.enabled && input.tenantTables.length > 0 && !input.locked ? [SCHEMA_LOCKDOWN_SQL] : [];

/** The tables this migration gives their policy: the wanted ones no snapshot records with one. */
export const newlyGuarded = (input: RowSecurityPlanInput): ReadonlySet<string> =>
  new Set(
    (input.enabled ? input.tenantTables : []).flatMap(({ table }) =>
      input.recorded.has(table) ? [] : [table],
    ),
  );

/** The tables whose policy a release wrote for another column, or for the same one's older type. */
export const movedPolicies = (input: RowSecurityPlanInput): readonly TenantTable[] =>
  input.enabled
    ? input.tenantTables.filter(({ table, column, type }) => {
        const generated = input.recorded.has(table)
          ? input.written.get(table)?.generated
          : undefined;
        return generated !== undefined && (generated.column !== column || generated.type !== type);
      })
    : [];

/**
 * A policy moved with its entity's `tenant:`, in the transaction. `before` is ahead of every table
 * statement and last on the way back: Postgres refuses to drop or retype a column a policy reads.
 */
export function movePolicies(before: Plan, after: Plan, input: RowSecurityPlanInput): void {
  for (const { table, column, type } of movedPolicies(input)) {
    const rule = input.written.get(table)?.generated?.rule;
    if (rule === undefined) continue;
    before.up.push(dropTenantPolicySql(table));
    before.down.push(createTenantPolicySql(table, rule));
    after.up.push(createTenantPolicySql(table, tenantRule(column, type)));
    after.down.push(dropTenantPolicySql(table));
  }
}

/**
 * Today's policy text on each table that still has an older release's. In the step outside the
 * transaction, so each statement holds ONE table's lock and lets go: `alter policy` takes ACCESS
 * EXCLUSIVE, and every tenant table's at once is a deadlock with the first request that reads two.
 * No reversal: the older text guards as well and only costs more.
 */
export function renewPolicies(concurrent: ConcurrentPlan, input: RowSecurityPlanInput): void {
  const moved = new Set(movedPolicies(input).map((entry) => entry.table));
  for (const { table, column, type } of input.enabled ? input.tenantTables : []) {
    if (!input.recorded.has(table) || moved.has(table)) continue;
    if (input.written.get(table)?.generated?.today !== false) continue;
    concurrent.policies.push(renewRowSecuritySql(table, column, type));
  }
}

/**
 * The policies an owner wrote by hand, which no statement above touches: replacing one would open
 * whatever it closed. `as restrictive` is the whole advice, because Postgres ORs every policy that
 * is not: the same rule in a plain second policy ADDS its rows, other tenants' among them.
 */
export function ownPolicies(input: RowSecurityPlanInput): readonly UnrenderedDeclaration[] {
  return (input.enabled ? input.tenantTables : []).flatMap(({ table, column, type }) => {
    const written = input.recorded.has(table) ? input.written.get(table) : undefined;
    if (written === undefined || written.generated !== undefined) return [];
    const own = `create policy "own_rule" on ${identifier(table).text} as restrictive using (<your rule>);`;
    return [
      {
        kind: 'invariant' as const,
        table,
        name: ROW_SECURITY_POLICY,
        cause: `migration "${written.migration}" wrote its own text for this policy, so x db gen neither renews it nor moves it with tenant:`,
        fix: `${own} ${renewRowSecuritySql(table, column, type)}   # both in a migration of its own, beside a copy of the newest .snapshot.json; without "as restrictive" your rule lets other tenants' rows in`,
      },
    ];
  });
}

/** What the snapshot records after this migration: the tables that carry the policy. */
export function rowSecurityAfter(input: RowSecurityPlanInput): ReadonlySet<string> {
  return new Set(input.enabled ? input.tenantTables.map((entry) => entry.table) : []);
}
