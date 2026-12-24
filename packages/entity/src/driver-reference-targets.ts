// Single responsibility: the stored rows a same-tenant key is judged by when a custom store holds
// them. The store is asked for each tenant's own target first, then for anybody's: a slug unique per
// org is held by many, and the one row read of it was whoever's came first.

import { keyOf } from './batch-read';
import { kindOf, valueAt } from './cursor';
import type { DriverRepo } from './driver-kit-types';
import type { EntityCore } from './entity';
import type { ReferenceDescription } from './registry';
import type { Tx } from './repo';
import type { Predicate } from './tenancy';

/** Referenced values, each under the spelling the target's column gives it. */
type Values = Map<string, unknown>;

/** The write whose keys are judged: its rows, the tenant column they name, and its transaction. */
export interface ReferencingWrite {
  readonly rows: readonly unknown[];
  readonly tenant: string;
  readonly tx: Tx | undefined;
}

/**
 * Each tenant's own target of `edge`, then, for a value its tenant lacks, anybody's — unscoped,
 * because the judge has to find a target elsewhere to refuse it. Read in the write's own
 * transaction: a parent stored a moment before in it is a parent.
 */
export const referenceTargets = async (
  store: DriverRepo<unknown>,
  target: EntityCore,
  targetTenant: string,
  edge: ReferenceDescription,
  { rows, tenant, tx }: ReferencingWrite,
): Promise<readonly unknown[]> => {
  const column = edge.targetProperty;
  const spell = (property: string, value: unknown): string =>
    keyOf(kindOf(target, property) ?? '', value);
  const spelledIn = (row: unknown): string => spell(column, valueAt(row, column));
  const orderBy = target.$primaryKey.map((key) => ({ column: key, direction: 'asc' as const }));
  const read = (values: Values, scope: readonly Predicate[] = []): Promise<readonly unknown[]> => {
    const where = [...scope, { column, op: 'in' as const, value: [...values.values()] }];
    const plan = { entity: target.$name, where, orderBy, limit: values.size };
    return store.select({ plan, after: undefined, limit: values.size, tx });
  };

  const wanted = new Map<string, { readonly whose: unknown; readonly values: Values }>();
  for (const row of rows) {
    const whose = valueAt(row, tenant);
    const value = valueAt(row, edge.property);
    if (whose == null || value == null) continue;
    const at = spell(targetTenant, whose);
    const group = wanted.get(at) ?? { whose, values: new Map() };
    group.values.set(spell(column, value), value);
    wanted.set(at, group);
  }

  const found: unknown[] = [];
  const missing: Values = new Map();
  for (const { whose, values } of wanted.values()) {
    const own = await read(values, [{ column: targetTenant, op: 'eq', value: whose }]);
    found.push(...own);
    const held = new Set(own.map(spelledIn));
    for (const [at, value] of values) if (!held.has(at)) missing.set(at, value);
  }
  // Until every value is answered for: one that many tenants hold fills a page, and a value it hid
  // would read as a target that is nowhere, which is accepted.
  while (missing.size > 0) {
    const asked = missing.size;
    const page = await read(missing);
    found.push(...page);
    for (const row of page) missing.delete(spelledIn(row));
    if (page.length < asked || missing.size === asked) break;
  }
  return found;
};
