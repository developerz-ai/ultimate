// The static half of the tenant proof, under the `exercise` step: an entity with no tenant column
// whose references reach one that has a tenant, and no `shared` reason, is a row of one tenant
// readable by id from another — the guard scopes only tables that carry the column.
//
// A view declares no reference, so its own query is read for the tables it names; that half warns.
// Pure: descriptions in, findings out (the tenant columns default to the registry's projection).

import { statementTables } from '@ultimat3/db';
import type { EntityDescription, TenantColumnDescription } from '@ultimat3/entity';
import { describeTenancy } from '@ultimat3/entity';
import type { Finding } from './output';
import { quoteArg } from './shell-quote';

/** `"<table>.<column>"` → the table. Physical names hold no `.`, so the first one splits it. */
const targetTable = (reference: string): string => reference.slice(0, reference.indexOf('.'));

/**
 * The tenant ROOTS: each table a tenant column of `entities` references (`orgs`, for
 * `orgId -> orgs.id`). It carries no tenant column because it IS the tenant — `seedGraph` holds one
 * row of it per tenant (`seed-graph.ts`'s `roots`, the same rule over entity objects).
 */
const tenantRoots = (
  byTable: ReadonlyMap<string, EntityDescription>,
  tenancy: readonly TenantColumnDescription[],
): ReadonlySet<string> => {
  const roots = new Set<string>();
  for (const { table, column } of tenancy) {
    const reference = byTable.get(table)?.columns.find((c) => c.column === column)?.references;
    if (reference === null || reference === undefined) continue;
    if (targetTable(reference) !== table) roots.add(targetTable(reference));
  }
  return roots;
};

/** Which tables an entity hangs off, as one walk reads it. */
type Parents = (entity: EntityDescription) => readonly string[];

const byForeignKey: Parents = (entity) =>
  entity.columns.flatMap((column) =>
    column.references === null ? [] : [targetTable(column.references)],
  );

/** The same, and each table a view's query names: a view declares no key to the rows it reads. */
const byKeyOrQuery: Parents = (entity) => [
  ...byForeignKey(entity),
  ...(entity.view === undefined ? [] : statementTables(entity.view.sql)),
];

/**
 * The shortest reference path from `start` to a tenant-columned entity or a tenant root, or
 * `null`. A `shared` entity is not walked through: its rows belong to no tenant by declaration, so
 * what hangs off it hangs off a global row. Either kind of tenant ends the walk, found.
 */
const pathToTenant = (
  start: EntityDescription,
  byTable: ReadonlyMap<string, EntityDescription>,
  roots: ReadonlySet<string>,
  parents: Parents,
): readonly string[] | null => {
  const seen = new Set([start.table]);
  const queue: (readonly EntityDescription[])[] = [[start]];
  for (let path = queue.shift(); path !== undefined; path = queue.shift()) {
    const here = path[path.length - 1];
    for (const table of here === undefined ? [] : parents(here)) {
      const next = byTable.get(table);
      if (next === undefined || seen.has(next.table)) continue;
      seen.add(next.table);
      if (next.orgScoped || roots.has(next.table)) {
        return [...path, next].map((entity) => entity.name);
      }
      if (next.shared === undefined) queue.push([...path, next]);
    }
  }
  return null;
};

const finding = (entity: EntityDescription, path: readonly string[], root: boolean): Finding => ({
  code: 'X_ENTITY_TENANT_UNDECLARED',
  cause: `${entity.name} has no tenant column and references ${path.join(' -> ')}, ${root ? 'the tenant root' : 'which has one'}, and declares no shared reason: a row of one tenant is readable by id from another. Add a tenant column to its columns, or declare why it belongs to no tenant`,
  fix: `orgId: uuid().tenant()   # in entity('${entity.name}', { columns }), then x db gen ${quoteArg(`${entity.table} tenant`)}; or shared: '<why it belongs to no tenant>' in that entity()`,
  // The registry records no declaring file, so the entity's name is the locator.
  at: entity.name,
});

/** An entity in reach of a tenant with nothing said about it, and the path that gets there. */
interface Unscoped {
  readonly entity: EntityDescription;
  readonly path: readonly string[];
  /** The path ends at the tenant ROOT, not at a table with a tenant column. */
  readonly root: boolean;
}

const unscopedOf = (
  entities: readonly EntityDescription[],
  tenancy: readonly TenantColumnDescription[],
  parents: Parents,
): readonly Unscoped[] => {
  const byTable = new Map(entities.map((entity) => [entity.table, entity]));
  const roots = tenantRoots(byTable, tenancy);
  const byName = new Map(entities.map((entity) => [entity.name, entity]));
  return [...entities]
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .flatMap((entity) => {
      if (entity.orgScoped || entity.shared !== undefined || roots.has(entity.table)) return [];
      const path = pathToTenant(entity, byTable, roots, parents);
      if (path === null) return [];
      const end = byName.get(path[path.length - 1] ?? '');
      return [{ entity, path, root: end !== undefined && !end.orgScoped }];
    });
};

/**
 * `tenancy` is which column scopes each tenant table — the description does not say — and only
 * rows naming a table in `entities` count, so a registered entity outside the set roots nothing.
 * By foreign key only: what a view's query reaches is `viewTenantWarnings`'.
 */
export function entityTenantFindings(
  entities: readonly EntityDescription[],
  tenancy: readonly TenantColumnDescription[] = describeTenancy(),
): readonly Finding[] {
  return unscopedOf(entities, tenancy, byForeignKey).map(({ entity, path, root }) =>
    finding(entity, path, root),
  );
}

/**
 * The same question of a VIEW, as warning lines. A view over a tenant's table whose query leaves
 * `org_id` out, or answers it under another name, carries no tenant column, so the guard scopes
 * none of its reads: `db.<view>.all()` answers every tenant's rows. A warning in 33.x because a new
 * red waits for the major (`wiki/Stability.md`); on `next` these join `entityTenantFindings`.
 */
export function viewTenantWarnings(
  entities: readonly EntityDescription[],
  tenancy: readonly TenantColumnDescription[] = describeTenancy(),
): readonly string[] {
  // A view whose columns declare a key to a tenant's table is a finding already, said once.
  const found = new Set(entityTenantFindings(entities, tenancy).map(({ at }) => at));
  return unscopedOf(entities, tenancy, byKeyOrQuery)
    .filter(({ entity }) => entity.view !== undefined && !found.has(entity.name))
    .map(
      ({ entity, path }) =>
        `X_ENTITY_TENANT_UNDECLARED view ${entity.name} reads ${path.join(' -> ')} and has no tenant column (left out of its query, or renamed), so every tenant reads every tenant's rows — fix: orgId: uuid().tenant()   # in entity('${entity.name}', { columns }), with org_id selected by view.sql under that name, then x db gen ${quoteArg(`${entity.table} tenant`)}; or shared: '<why every tenant may read it>' in that entity()`,
    );
}
