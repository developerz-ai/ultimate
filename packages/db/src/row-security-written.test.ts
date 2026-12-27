// What the migrations left as each table's tenant policy, and what `x db gen` and the gate do about
// it: an older text is renewed, a policy on another column moves with its entity, and one somebody
// wrote by hand is left alone and named.

import { describe, expect, test } from 'bun:test';
import { declaredSchema } from './drift';
import { rowSecurityDifferences, rowSecurityDrift } from './drift-row-security';
import type { EntityDescriptionLike } from './entity-shape';
import { type GeneratedMigration, generateMigration } from './generate';
import type { SchemaDescription } from './introspect';
import type { Migration } from './migrate';
import { tenantPoliciesIn } from './row-security-written';
import { statementsOf } from './statement-split';

const CROSS = `current_setting('x.cross', true) = 'on'`;
const tenantIs = (column: string) =>
  `"${column}" = nullif(current_setting('x.tenant', true), '')::uuid`;
/** What `x db gen` wrote through 31.49, and from 31.50 through 33.2. */
const OLDER = {
  or: `(${tenantIs('org_id')} or ${CROSS})`,
  case: `(case when ${CROSS} then true else ${tenantIs('org_id')} end)`,
};
const create = (rule: string, table = 'posts') =>
  `create policy "ultimate_tenant" on "${table}" using ${rule} with check ${rule};`;

const column = (name: string, primaryKey = false) => ({
  property: name,
  column: name,
  kind: 'uuid',
  notNull: primaryKey,
  primaryKey,
  unique: false,
  hasDefault: false,
  check: null,
  references: null,
});
const posts = (...columns: readonly string[]): EntityDescriptionLike => ({
  name: 'posts',
  table: 'posts',
  primaryKey: ['id'],
  columns: [column('id', true), ...columns.map((name) => column(name))],
  indexes: [],
});
const on = (tenant: string) => ({
  enabled: true,
  tenants: [{ table: 'posts', column: tenant }],
});
const TODAY = generateMigration({
  entities: [posts('org_id')],
  current: { tables: [] },
  name: 'initial',
  now: new Date('2026-01-01T00:00:00Z'),
  rowSecurity: on('org_id'),
});
const asMigration = (from: GeneratedMigration, up = from.up): Migration => ({
  id: from.id,
  name: from.name,
  up,
  down: from.down,
  snapshot: from.snapshot,
});
/** The app as `statement` left it: the first migration, its policy written as `statement`. */
const appWith = (statement: string): readonly Migration[] => [
  asMigration(
    TODAY,
    TODAY.up.replace(/create policy [^;]*;/, () => statement),
  ),
];
const current = (migrations: readonly Migration[]): SchemaDescription =>
  declaredSchema(migrations) ?? { tables: [] };
const next = (
  migrations: readonly Migration[],
  entity: EntityDescriptionLike,
  tenant: string,
  extra: Partial<Parameters<typeof generateMigration>[0]> = {},
) =>
  generateMigration({
    entities: [entity],
    current: current(migrations),
    name: 'next',
    now: new Date('2026-02-01T00:00:00Z'),
    rowSecurity: on(tenant),
    ...extra,
  });
const policyStatements = (sql: string): readonly string[] =>
  statementsOf(sql)
    .map((statement) => statement.replace(/^(?:--[^\n]*\n)+/, ''))
    .filter((statement) => / policy /.test(statement));

describe('tenantPoliciesIn', () => {
  const of = (...ups: readonly string[]) =>
    tenantPoliciesIn(ups.map((up, at) => ({ id: `${at}_m`, name: 'm', up, down: '' }))).get(
      'posts',
    );

  test('the last statement about a table is what it has, whoever wrote it', () => {
    expect(of(create(OLDER.or))?.generated).toMatchObject({
      column: 'org_id',
      type: 'uuid',
      today: false,
    });
    expect(of(create(OLDER.or), create(OLDER.case))?.generated?.today).toBe(false);
    expect(of(create(OLDER.or), TODAY.up)?.generated?.today).toBe(true);
    expect(of(TODAY.up, 'drop policy if exists "ultimate_tenant" on "posts";')).toBeUndefined();
    expect(of('create policy "mine" on "posts" using (true);')).toBeUndefined();
  });

  test('a text no release wrote is somebody`s own, however it is spelled', () => {
    for (const statement of [
      create(`(${OLDER.case} and not hidden)`),
      create(OLDER.case).replace('"org_id"', '"team_id"'),
      `alter policy ultimate_tenant on public.posts using (true);`,
      `-- why\nALTER POLICY "ultimate_tenant" ON "posts" RENAME TO "old";`,
      create(OLDER.case).replace(' using ', ' as permissive for select using '),
    ]) {
      const written = of(TODAY.up, statement);
      expect(written, statement).toBeDefined();
      expect(written?.migration).toBe('1_m');
      expect(written?.generated, statement).toBeUndefined();
    }
  });
});

describe('x db gen over what is written', () => {
  test('an older text is renewed once, outside the transaction, with nothing to reverse', () => {
    for (const rule of Object.values(OLDER)) {
      const app = appWith(create(rule));
      const migration = next(app, posts('org_id'), 'org_id');
      expect(migration.transactional).toBe(false);
      expect(policyStatements(migration.up)).toEqual([
        expect.stringMatching(
          /^alter policy "ultimate_tenant" on "posts" using \(case when \(select /,
        ),
      ]);
      expect(migration.down.trim()).toBe('');
      expect(next([...app, asMigration(migration)], posts('org_id'), 'org_id').up.trim()).toBe('');
    }
  });

  test('beside another change the renewal is the step after it', () => {
    const migration = next(appWith(create(OLDER.case)), posts('org_id', 'note_id'), 'org_id');
    expect(migration.up).toContain('add column "note_id"');
    expect(migration.up).not.toContain('policy');
    expect(migration.followUp?.up).toContain('alter policy "ultimate_tenant" on "posts"');
  });

  test('with the flag off a policy is dropped, never renewed first', () => {
    const migration = next(appWith(create(OLDER.case)), posts('org_id'), 'org_id', {
      rowSecurity: { enabled: false, tenants: on('org_id').tenants },
    });
    expect(migration.up).toContain('drop policy if exists "ultimate_tenant" on "posts";');
    expect(migration.up).not.toContain('alter policy');
    expect(migration.followUp).toBeUndefined();
  });

  test('a policy moves with `tenant:`, in one transaction, and back again', () => {
    for (const [name, app] of [
      ['today', [asMigration(TODAY)]],
      ['older', appWith(create(OLDER.or))],
    ] as const) {
      const migration = next(app, posts('org_id', 'team_id'), 'team_id');
      expect(migration.followUp, name).toBeUndefined();
      const [dropped, created] = policyStatements(migration.up);
      expect(dropped).toBe('drop policy if exists "ultimate_tenant" on "posts"');
      expect(created).toContain('create policy "ultimate_tenant" on "posts" using (case');
      expect(created).toContain('"team_id" = ');
      expect(created).not.toContain('org_id');
      // Exactly the policy that was there, whichever release wrote it.
      const back = policyStatements(migration.down);
      expect(back[0]).toBe('drop policy if exists "ultimate_tenant" on "posts"');
      expect(`${back[1]};`).toBe(policyStatements(app[0]?.up ?? '')[0]?.concat(';') ?? '');
      const after = [...app, asMigration(migration)];
      expect(next(after, posts('org_id', 'team_id'), 'team_id').up.trim()).toBe('');
    }
  });

  test('the old column can go in the same migration: the policy lets go of it first', () => {
    const migration = next([asMigration(TODAY)], posts('team_id'), 'team_id', {
      name: 'drop org_id',
      allowDestructive: true,
      rollingUnsafe: true,
    });
    const at = (text: string): number => migration.up.indexOf(text);
    expect(at('drop policy')).toBeLessThan(at('drop column "org_id"'));
    expect(at('drop column "org_id"')).toBeLessThan(at('create policy'));
    const back = (text: string): number => migration.down.indexOf(text);
    expect(back('"org_id" = ')).toBeGreaterThan(back('add column "org_id"'));
  });

  test('a policy written by hand is never replaced, and every run says what to do', () => {
    const app = appWith(create(`(${OLDER.case} and not hidden)`));
    const migration = next(app, posts('org_id'), 'org_id');
    expect(migration.up.trim()).toBe('');
    expect(migration.unrendered).toEqual([
      {
        kind: 'invariant',
        table: 'posts',
        name: 'ultimate_tenant',
        cause: expect.stringContaining(`"${TODAY.id}" wrote its own text`),
        fix: expect.stringContaining('create policy "own_rule" on "posts" as restrictive using ('),
      },
    ]);
    // Beside another change too, and still not replaced: not even when the tenant moved.
    const moved = next(app, posts('org_id', 'team_id'), 'team_id');
    expect(moved.up).toContain('add column "team_id"');
    expect(policyStatements(moved.up)).toEqual([]);
    expect(moved.up).toContain('-- UNRENDERED: 1 declaration');
    // Settled as told, there is nothing left to say.
    const [entry] = migration.unrendered;
    const told = (entry?.fix ?? '').split('   #')[0]?.replace('<your rule>', 'not hidden') ?? '';
    const settled = [...app, { id: '20260301000000_own', name: 'own', up: told, down: '' }];
    const last = generateMigration({
      entities: [posts('org_id')],
      current: { ...current(app), tenantPolicies: tenantPoliciesIn(settled) },
      name: 'last',
      rowSecurity: on('org_id'),
    });
    expect(last.up.trim()).toBe('');
    expect(last.unrendered).toEqual([]);
  });
});

describe('the gate over what is written', () => {
  const judged = (app: readonly Migration[], tenant: string) =>
    rowSecurityDifferences([posts('org_id', 'team_id')], current(app), on(tenant));

  test('a policy this release wrote on another column than the entity`s is drift', () => {
    const [difference, ...rest] = judged([asMigration(TODAY)], 'team_id');
    if (difference === undefined) expect.unreachable('a moved tenant was not reported');
    expect(rest).toEqual([]);
    expect(difference).toEqual({ table: 'posts', direction: 'missing', movedFrom: 'org_id' });
    const error = rowSecurityDrift(difference);
    expect(error.code).toBe('X_DB_ROW_SECURITY_DRIFT');
    expect(error.cause).toContain('still reads "org_id"');
    // What a program reads: a table that never had a policy says neither.
    expect(error.meta).toEqual({ table: 'posts', direction: 'missing', movedFrom: 'org_id' });
    expect(error.fix).toBe('x db gen "row security"');
    expect(judged([asMigration(TODAY)], 'org_id')).toEqual([]);
  });

  test('a policy that casts to the type the column had is drift, and not a moved tenant', () => {
    const retyped = {
      ...posts('org_id'),
      columns: [column('id', true), { ...column('org_id'), kind: 'text' }],
    };
    const found = rowSecurityDifferences([retyped], current([asMigration(TODAY)]), on('org_id'));
    expect(found).toEqual([{ table: 'posts', direction: 'missing', retypedFrom: 'uuid' }]);
    const [difference] = found;
    if (difference === undefined) return expect.unreachable('a retyped tenant was not reported');
    const error = rowSecurityDrift(difference);
    expect(error.cause).not.toContain('no longer names');
    expect(error.cause).toContain('casts the tenant to uuid');
    expect(error.meta).toEqual({ table: 'posts', direction: 'missing', retypedFrom: 'uuid' });
    // The generation its fix names is the repair: the policy lets go, the column changes, it returns.
    const { up } = next([asMigration(TODAY)], retyped, 'org_id', { rollingUnsafe: true });
    expect(up).toContain('drop policy');
    expect(up).toContain('alter column "org_id"');
    expect(up.indexOf('drop policy')).toBeLessThan(up.indexOf('alter column "org_id"'));
    expect(up.indexOf('alter column "org_id"')).toBeLessThan(up.indexOf('::text)'));
  });

  test('an app that was green on an older release stays green', () => {
    for (const rule of Object.values(OLDER)) {
      expect(judged(appWith(create(rule)), 'org_id')).toEqual([]);
      expect(judged(appWith(create(rule)), 'team_id')).toEqual([]);
    }
    expect(judged(appWith(create('(org_id is not null)')), 'team_id')).toEqual([]);
  });
});
