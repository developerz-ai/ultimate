// TEST-ONLY. A renamed column on a server that holds rows, one case per thing Postgres hangs on a
// column: run by the embedded PGlite (`column-rename-embedded.test.ts`) and by Postgres
// (`column-rename.live.test.ts`). Each is written by `generateMigration`, applied and rolled back.

import { expect } from 'bun:test';
import type { DbClient } from './client';
import { checkDrift, declaredSchema } from './drift';
import type { ColumnDescriptionLike, EntityDescriptionLike } from './entity-shape';
import { DbError } from './errors';
import { type GeneratedMigration, generateMigration } from './generate';
import type { RowSecurityOption } from './generate-row-security';
import { introspectSchema, type SchemaDescription } from './introspect';
import { type Migration, migrate, rollback } from './migrate';
import { AT, tableOf, textColumn, uuidColumn } from './rolling-fixture';
import { raw } from './sql';

const ID = '00000000-0000-7000-8000-000000000001';
const OTHER = '00000000-0000-7000-8000-000000000002';

export interface RenameCase {
  readonly from: string;
  readonly to: string;
  /** The entities, with the column under the name given. */
  readonly entities: (column: string) => readonly EntityDescriptionLike[];
  readonly rows: readonly string[];
  /** What must read the same before, after and once rolled back; `{c}` is the column. */
  readonly read: string;
  readonly rowSecurity?: (column: string) => RowSecurityOption;
  /** Anything else the renamed schema has to do. */
  readonly after?: (client: DbClient) => Promise<void>;
}

const required = { notNull: true };
const plain = { unique: false, where: null, order: null } as const;
const id = `'${ID}'`;
const other = `'${OTHER}'`;

const say = (client: DbClient, statement: string): Promise<unknown> =>
  client.execute(raw(statement));
/** Refused by `why` and nothing else: the SQLSTATE, and the constraint where the server names one. */
const refused = async (client: DbClient, statement: string, why: string): Promise<void> => {
  const outcome = await say(client, statement).then(
    () => 'accepted',
    (error: unknown) => {
      const { sqlState, constraint } = error instanceof DbError ? (error.meta ?? {}) : {};
      return [sqlState, constraint].filter((each) => each !== undefined).join(' ');
    },
  );
  expect(`${statement}: ${outcome}`).toBe(`${statement}: ${why}`);
};

const posts = (columns: readonly ColumnDescriptionLike[], extra = {}): EntityDescriptionLike =>
  tableOf('posts', columns, extra);

export const RENAMES: Readonly<Record<string, RenameCase>> = {
  'a required text column': {
    from: 'title',
    to: 'headline',
    entities: (c) => [posts([textColumn(c, required)])],
    rows: [`insert into posts values (${id}, 'Hello'), (${other}, 'Second')`],
    read: 'select id, {c} as value from posts order by id',
    after: (client) =>
      refused(client, `insert into posts (id) values (gen_random_uuid())`, '23502'),
  },
  'a default, its own CHECK, an invariant and every kind of index over it': {
    from: 'state',
    to: 'status',
    entities: (c) => [
      posts(
        [
          textColumn(c, {
            ...required,
            hasDefault: true,
            default: { kind: 'value', value: 'draft' },
            check: `"${c}" in ('draft', 'live', 'state')`,
          }),
          textColumn('slug'),
        ],
        {
          indexes: [
            { ...plain, name: `posts_${c}_idx`, columns: [c] },
            { ...plain, name: `posts_slug_${c}_key`, columns: ['slug', c], unique: true },
            { ...plain, name: 'posts_live_idx', columns: ['slug'], where: `${c} = 'state'` },
            { ...plain, name: 'posts_fold_idx', columns: [c], expression: `lower("${c}")` },
            { ...plain, name: 'posts_with_idx', columns: ['slug'], include: [c] },
          ],
          invariants: [
            {
              name: 'slugged',
              kind: 'check',
              message: 'a live post has a slug',
              sql: `"${c}" <> 'live' or slug is not null`,
              where: null,
            },
          ],
        },
      ),
    ],
    rows: [`insert into posts values (${id}, default, 'a'), (${other}, 'live', 'b')`],
    read: 'select id, {c} as value from posts order by id',
    after: async (client) => {
      await refused(
        client,
        `insert into posts values (gen_random_uuid(), 'gone', 'c')`,
        '23514 posts_status_check',
      );
      await refused(
        client,
        `insert into posts values (gen_random_uuid(), 'live', null)`,
        '23514 posts_slugged_check',
      );
      await refused(
        client,
        `insert into posts values (gen_random_uuid(), 'live', 'b')`,
        '23505 posts_slug_status_key',
      );
    },
  },
  'a unique column another table references': {
    from: 'slug',
    to: 'handle',
    entities: (c) => [
      posts([textColumn(c, { ...required, unique: true })], {
        indexes: [{ ...plain, name: `posts_${c}_key`, columns: [c], unique: true }],
      }),
      tableOf('comments', [
        textColumn('post_slug', { references: `posts.${c}`, onDelete: 'cascade' }),
      ]),
    ],
    rows: [`insert into posts values (${id}, 'a')`, `insert into comments values (${other}, 'a')`],
    read: 'select {c} as value, (select count(*)::int from comments) as held from posts',
    after: (client) =>
      refused(
        client,
        `insert into comments values (gen_random_uuid(), 'z')`,
        '23503 comments_post_slug_fkey',
      ),
  },
  'a foreign key and the counter that follows it': {
    from: 'post_id',
    to: 'article_id',
    entities: (c) => [
      posts(
        [
          uuidColumn('replies', {
            kind: 'integer',
            hasDefault: true,
            default: { kind: 'value', value: 0 },
          }),
        ],
        {
          counts: [
            { column: 'replies', key: 'id', table: 'comments', references: c, softDelete: null },
          ],
        },
      ),
      tableOf('comments', [uuidColumn(c, { references: 'posts.id' })], {
        indexes: [{ ...plain, name: `comments_${c}_idx`, columns: [c] }],
      }),
    ],
    rows: [`insert into posts values (${id}, 0)`, `insert into comments values (${other}, ${id})`],
    read: 'select {c} as value, (select replies from posts) as counted from comments',
    after: async (client) => {
      await say(client, `insert into comments values ('${ID}', ${id})`);
      expect(await client.query(raw('select replies from posts'))).toEqual([{ replies: 2 }]);
      await say(client, `delete from comments where id = '${ID}'`);
    },
  },
  'the primary key, another table pointing at it': {
    from: 'code',
    to: 'sku',
    entities: (c) => [
      {
        ...tableOf('products'),
        primaryKey: [c],
        columns: [textColumn(c, { ...required, primaryKey: true })],
      },
      tableOf('lines', [textColumn('product', { ...required, references: `products.${c}` })]),
    ],
    rows: [`insert into products values ('a')`, `insert into lines values (${id}, 'a')`],
    read: 'select {c} as value, (select product from lines) as line from products',
  },
  'what a generated column and a view are computed from': {
    from: 'title',
    to: 'headline',
    entities: (c) => [
      posts([
        textColumn(c, required),
        textColumn('loud', { generated: `upper("${c}")` }),
        textColumn('length', { kind: 'integer', generated: `length(${c})` }),
      ]),
      { ...tableOf('titles'), view: { sql: `select id, "${c}" as shown from posts` } },
    ],
    rows: [`insert into posts (id, "title") values (${id}, 'Hello')`],
    read: 'select {c} as value, loud, length, (select shown from titles) as shown from posts',
  },
  // Its text does not change, and Postgres leaves its output column under the old name.
  'a view that takes every column': {
    from: 'title',
    to: 'headline',
    entities: (c) => [
      posts([textColumn(c, required)]),
      { ...tableOf('whole'), view: { sql: 'select * from posts' } },
    ],
    rows: [`insert into posts values (${id}, 'Hello')`],
    read: 'select {c} as value from whole',
  },
  'the tenant column a row security policy reads': {
    from: 'org_id',
    to: 'account_id',
    entities: (c) => [
      posts([uuidColumn(c)], { indexes: [{ ...plain, name: `posts_${c}_idx`, columns: [c] }] }),
    ],
    rowSecurity: (c) => ({ enabled: true, tenants: [{ table: 'posts', column: c }] }),
    rows: [`insert into posts values (${id}, ${other})`],
    read: 'select {c} as value from posts',
    after: async (client) => {
      const [policy] = await client.query<{ qual: string }>(
        raw(`select qual from pg_policies where tablename = 'posts'`),
      );
      expect(policy?.qual).toContain('account_id');
    },
  },
  'both ends of a same-tenant key': {
    from: 'org_id',
    to: 'account_id',
    entities: (c) => [
      posts([uuidColumn(c)]),
      tableOf('comments', [
        uuidColumn(c),
        uuidColumn('post_id', {
          notNull: false,
          references: 'posts.id',
          onDelete: 'set null',
          sameTenant: { column: c, targetColumn: c },
        }),
      ]),
    ],
    rows: [
      `insert into posts values (${id}, ${other})`,
      `insert into comments values (${id}, ${other}, ${id})`,
    ],
    read: 'select p.{c} as value, c.{c} as also from posts p join comments c on c.post_id = p.id',
    after: (client) =>
      refused(
        client,
        `insert into comments values (gen_random_uuid(), ${id}, ${id})`,
        '23503 comments_post_id_tenant_fkey',
      ),
  },
  'the column a same-tenant key clears when its target goes': {
    from: 'post_id',
    to: 'article_id',
    entities: (c) => [
      posts([uuidColumn('org_id')]),
      tableOf('comments', [
        uuidColumn('org_id'),
        uuidColumn(c, {
          notNull: false,
          references: 'posts.id',
          onDelete: 'set null',
          sameTenant: { column: 'org_id', targetColumn: 'org_id' },
        }),
      ]),
    ],
    rows: [
      `insert into posts values (${id}, ${other})`,
      `insert into comments values (${id}, ${other}, ${id})`,
    ],
    read: 'select {c} as value, org_id from comments',
    after: async (client) => {
      await say(client, `insert into posts values (${other}, ${other})`);
      await say(client, `insert into comments values (${other}, ${other}, ${other})`);
      await say(client, `delete from posts where id = ${other}`);
      const cleared = `delete from comments where id = ${other} returning article_id, org_id`;
      expect(await client.query(raw(cleared))).toEqual([{ article_id: null, org_id: OTHER }]);
    },
  },
  'the column a table is partitioned by': {
    from: 'at',
    to: 'seen_at',
    entities: (c) => [
      {
        ...tableOf('events'),
        primaryKey: ['id', c],
        columns: [
          uuidColumn('id', { primaryKey: true }),
          uuidColumn(c, { kind: 'timestamptz', primaryKey: true }),
          textColumn('kind'),
        ],
        partition: { column: c, interval: 'month', ahead: 1 },
      },
    ],
    rows: [`insert into events values (${id}, now(), 'k')`],
    read: 'select {c} as value, kind from events',
    after: async (client) => {
      await say(client, `insert into events values (${other}, now(), 'k')`);
      await say(client, `delete from events where id = ${other}`);
    },
  },
};

const files = (generated: GeneratedMigration): readonly Migration[] =>
  [generated, ...(generated.followUp === undefined ? [] : [generated.followUp])].map(
    ({ id: file, name, up, down, snapshot }) => ({ id: file, name, up, down, snapshot }),
  );

/** The names of a table's indexes, keys and CHECKs. Drift matches a key by where it points, not by name. */
const namesOf = (schema: SchemaDescription | undefined): readonly string[] =>
  (schema?.tables ?? [])
    .flatMap((table) => [
      ...table.indexes.filter((index) => !index.primary).map((index) => index.name),
      ...table.foreignKeys.map((key) => key.name),
      ...(table.checkNames ?? (table.checks ?? []).map((check) => check.name)),
    ])
    .sort();

/** A fresh database per case is the caller's to give: this creates tables and leaves them. */
export async function proveRename(client: DbClient, given: RenameCase): Promise<void> {
  const { from, to, entities, rowSecurity } = given;
  const secured = (column: string) =>
    rowSecurity === undefined ? {} : { rowSecurity: rowSecurity(column) };
  const read = (column: string) => client.query(raw(given.read.replaceAll('{c}', column)));

  const initial = files(
    generateMigration({ entities: entities(from), name: 'initial', now: AT, ...secured(from) }),
  );
  await migrate({ client, migrations: initial, appVersion: 'test' });
  for (const row of given.rows) await say(client, row);
  const stored = await read(from);
  expect(stored.length).toBeGreaterThan(0);

  const later = { now: new Date(AT.getTime() + 60_000), ...secured(to) };
  const rename = files(
    generateMigration({
      entities: entities(to),
      current: declaredSchema(initial),
      name: `rename ${from} to ${to}`,
      rollingUnsafe: true,
      ...later,
    }),
  );
  // One file: nothing is built again, whatever was named after the column.
  expect(rename.map((file) => file.id)).toEqual([`20261102120100_rename_${from}_to_${to}`]);
  const migrations = [...initial, ...rename];
  await migrate({ client, migrations, appVersion: 'test' });
  expect(await read(to)).toEqual(stored);
  expect((await checkDrift({ client, migrations })).differences).toEqual([]);
  expect(namesOf(await introspectSchema({ client }))).toEqual(namesOf(declaredSchema(migrations)));
  await given.after?.(client);

  const again = generateMigration({
    entities: entities(to),
    current: declaredSchema(migrations),
    name: 'again',
    ...later,
  });
  expect(again.up).toBe('');

  await rollback({ client, migrations, steps: rename.length });
  expect(await read(from)).toEqual(stored);
  expect((await checkDrift({ client, migrations: initial })).differences).toEqual([]);
}
