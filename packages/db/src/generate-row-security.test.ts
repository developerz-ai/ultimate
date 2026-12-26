// `x db gen` with `database.rowSecurity`: the policy on every tenant table, typed off the column,
// recorded on the snapshot so a second run writes nothing, and dropped when the flag goes off.

import { describe, expect, test } from 'bun:test';
import { declaredSchema } from './drift';
import type { EntityDescriptionLike } from './entity-shape';
import { type GeneratedMigration, generateMigration } from './generate';
import type { RowSecurityOption } from './generate-row-security';
import { findTable, type SchemaDescription } from './introspect';
import { SCHEMA_LOCKDOWN_SQL } from './row-security';
import { snapshotJson } from './snapshot-json';
import { parseSnapshot } from './snapshot-parse';
import { statementsOf } from './statement-split';
import { ungeneratableStatements } from './ungeneratable';

const col = (column: string, kind: string, primaryKey = false) => ({
  property: column,
  column,
  kind,
  notNull: true,
  primaryKey,
  unique: false,
  hasDefault: false,
  check: null,
  references: null,
});

const posts: EntityDescriptionLike = {
  name: 'posts',
  table: 'posts',
  primaryKey: ['id'],
  columns: [col('id', 'uuid', true), col('org_id', 'uuid')],
  indexes: [],
};
const tags: EntityDescriptionLike = { ...posts, name: 'tags', table: 'tags' };
const ON: RowSecurityOption = { enabled: true, tenants: [{ table: 'posts', column: 'org_id' }] };
const NOW = new Date('2026-11-06T00:00:00Z');

const gen = (current: SchemaDescription, rowSecurity?: RowSecurityOption) =>
  generateMigration({
    entities: [posts, tags],
    current,
    name: 'row security',
    now: NOW,
    ...(rowSecurity === undefined ? {} : { rowSecurity }),
  });

describe('x db gen · row security', () => {
  const initial = gen({ tables: [] }).snapshot;

  test('flag on: enable, force and the policy on the tenant table only, cast to its type', () => {
    const migration = gen(initial, ON);
    expect(migration.up).toContain('alter table "posts" enable row level security;');
    expect(migration.up).toContain('alter table "posts" force row level security;');
    expect(migration.up).toContain(
      `create policy "ultimate_tenant" on "posts" using (case when (select current_setting('x.cross', true)) = 'on' then true else "org_id" = (select nullif(current_setting('x.tenant', true), '')::uuid) end)`,
    );
    expect(migration.up).not.toContain('"tags" enable');
    expect(migration.down).toContain('drop policy if exists "ultimate_tenant" on "posts";');
    expect(findTable(migration.snapshot, 'posts')?.rowSecurity).toBe(true);
    expect(findTable(migration.snapshot, 'tags')).not.toHaveProperty('rowSecurity');
  });

  test('the record survives the sidecar, so the second run writes nothing', () => {
    const recorded = parseSnapshot(JSON.parse(snapshotJson(gen(initial, ON).snapshot)));
    expect(recorded === undefined ? undefined : findTable(recorded, 'posts')?.rowSecurity).toBe(
      true,
    );
    expect(gen({ ...(recorded ?? initial), schemaLocked: true }, ON).up.trim()).toBe('');
  });

  test('who may create in the schema is settled once, first, and again when a release changes it', () => {
    const next = (...migrations: readonly GeneratedMigration[]): GeneratedMigration =>
      gen(declaredSchema(migrations) ?? initial, ON);
    const migration = gen(initial, ON);
    expect(statementsOf(migration.up)[0]).toBe(SCHEMA_LOCKDOWN_SQL.slice(0, -1));
    expect(ungeneratableStatements(migration.up)).toEqual([]);
    expect(next(migration).up).toBe('');
    // A checkout with the other line ending holds the same block.
    expect(next({ ...migration, up: migration.up.replaceAll('\n', '\r\n') }).up).toBe('');
    // An app of an earlier release has its policies and not this; one text of it is replaced once.
    const before = { ...migration, up: migration.up.replace(SCHEMA_LOCKDOWN_SQL, () => '') };
    const older = {
      ...migration,
      up: migration.up.replace('for pass in 1..2', 'for pass in 1..3'),
    };
    for (const app of [before, older]) {
      const step = next(app);
      expect(statementsOf(step.up)).toEqual([SCHEMA_LOCKDOWN_SQL.slice(0, -1)]);
      // Rolled back, the right stays taken away: nothing of the release's needs it.
      expect(step.down).toBe('');
      expect(next(app, { ...step, id: `${step.id}_1` }).up).toBe('');
    }
  });

  test('no tenant table, or the flag off: not a word about the schema', () => {
    expect(gen(initial, { enabled: true, tenants: [] }).up).toBe('');
    expect(gen({ tables: [] }, { enabled: false, tenants: ON.tenants }).up).not.toContain('do $');
  });

  test('flag off (or absent) on a recorded table: the policy is dropped and down restores it', () => {
    const recorded = gen(initial, ON).snapshot;
    const off = gen(recorded, { enabled: false, tenants: ON.tenants });
    expect(off.up).toContain('drop policy if exists "ultimate_tenant" on "posts";');
    expect(off.down).toContain('create policy "ultimate_tenant" on "posts"');
    expect(findTable(off.snapshot, 'posts')).not.toHaveProperty('rowSecurity');
    expect(gen(recorded).up).toContain('alter table "posts" disable row level security;');
  });

  test('a recorded table this migration drops is dropped once, never its policy after it', () => {
    const recorded = gen(initial, ON).snapshot;
    const dropped = generateMigration({
      entities: [tags],
      current: recorded,
      name: 'drop posts',
      now: NOW,
      allowDestructive: true,
      rowSecurity: { enabled: true, tenants: [] },
    });
    expect(dropped.up).toContain('drop table "posts";');
    expect(dropped.up).not.toContain('drop policy');
  });
});
