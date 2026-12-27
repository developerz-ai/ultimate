// A right granted on a view by another session while a migration rebuilds it: refused aloud, never
// given to the view that is about to go. Skips unless `TEST_DATABASE_URL`.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { DbClient } from './client';
import type { EntityDescriptionLike } from './entity-shape';
import { generateMigration } from './generate';
import type { SchemaDescription } from './introspect';
import {
  openPartitionDatabase,
  type PartitionDatabase,
  startedWhileHeld,
} from './partition-live-fixture';
import { run } from './partition-security-fixture';
import { raw } from './sql';
import { statementsOf } from './statement-split';
import { giveViewGrantsSql, keepViewGrantsSql } from './view-grants';

const url = Bun.env['TEST_DATABASE_URL'];
const hasPostgres = typeof url === 'string' && url.length > 0;

/** `sales`, whose rows a policy is to divide by `org`, or a view over it. */
const entity = (over: Partial<EntityDescriptionLike>): EntityDescriptionLike => ({
  name: 'sales',
  table: 'sales',
  primaryKey: ['id'],
  columns: ['id', 'org'].map((name) => ({
    property: name,
    column: name,
    kind: 'text',
    notNull: true,
    primaryKey: name === 'id',
    unique: false,
    hasDefault: false,
    check: null,
    references: null,
  })),
  indexes: [],
  ...over,
});

/** As a migration is sent: in one transaction. */
const whole = (client: DbClient, ...statements: readonly string[]): Promise<void> =>
  run(client, 'begin', ...statements, 'commit');

describe.skipIf(!hasPostgres)('live · postgres · a grant beside a view that is rebuilt', () => {
  let database: PartitionDatabase;
  beforeAll(async () => {
    database = await openPartitionDatabase(url ?? '');
  });
  afterAll(() => database?.close());

  test.each([
    ['select', 'view', ''],
    ['select', 'materialized view', ''],
    ['select (one)', 'view', ''],
    ['select (one)', 'materialized view', ''],
    ['select (one)', 'view', ' whose column has a grant'],
  ])('a %s on the %s%s waits for the migration, and then fails', async (right, kind, granted) => {
    const { migrator, serving, tool } = database;
    const other = database.as();
    const create = `create ${kind} rebuilt as select 1 as one, 2 as two`;
    await run(migrator, create);
    if (granted !== '') await run(migrator, `grant select (one) on rebuilt to ${serving}`);
    const outcome = await startedWhileHeld(
      database,
      [keepViewGrantsSql(['rebuilt'])],
      () => run(other, `grant ${right} on rebuilt to ${tool}`),
      [`drop ${kind} rebuilt`, create, giveViewGrantsSql(['rebuilt'])],
    );
    expect(outcome).toMatchObject({ meta: { sqlState: 'XX000' } });
    // Made again, as its error asks, it is on the view that is there.
    await run(other, `grant ${right} on rebuilt to ${tool}`);
    await run(database.as(tool), 'select one from rebuilt');
    await run(migrator, `drop ${kind} rebuilt`);
  });

  test.each(['view', 'materialized view'])(
    'every grant on a column of a %s is as it was, its owner`s own included',
    async (kind) => {
      const { migrator, owner, tool } = database;
      const create = [
        `create ${kind} rebuilt as select 1 as one, 2 as two, 3 as three`,
        // Postgres takes one without a column, and there is no list of none.
        'create view bare as select',
      ];
      const drop = [`drop ${kind} rebuilt`, 'drop view bare'];
      const rights = async (): Promise<readonly (string | null)[]> =>
        (
          await migrator.query<{ acl: string | null }>(
            raw(
              `select attacl::text as acl from pg_attribute where attrelid = 'rebuilt'::regclass and attnum > 0 order by attnum`,
            ),
          )
        ).map(({ acl }) => acl);
      await run(
        migrator,
        ...create,
        `grant references (one), select (two) on rebuilt to ${owner}`,
        `grant select (two) on rebuilt to ${tool} with grant option`,
      );
      const before = await rights();
      expect(before).toEqual([
        expect.stringContaining(`${owner}=x/`),
        expect.stringContaining(`${tool}=r*/`),
        null,
      ]);
      const names = ['rebuilt', 'bare'];
      await whole(migrator, keepViewGrantsSql(names), ...drop, ...create, giveViewGrantsSql(names));
      expect(await rights()).toEqual(before);
      await run(migrator, ...drop);
    },
  );

  // A view reads with its owner's rights: a superuser's would read past every policy.
  test.each(['view', 'materialized view'])(
    'a %s of another owner that a superuser rebuilds stays that owner`s, grants and all',
    async (kind) => {
      const { serving, tool } = database;
      const superuser = database.as();
      const create = `create ${kind} rebuilt as select 1 as one`;
      const state = (): Promise<unknown> =>
        superuser.one(
          raw(
            `select pg_get_userbyid(relowner)::text as owner, relacl::text as acl from pg_class where relname = 'rebuilt'`,
          ),
        );
      await run(
        superuser,
        create,
        `alter table rebuilt owner to ${tool}`,
        `grant select on rebuilt to ${serving}`,
        `revoke insert on rebuilt from ${tool}`,
      );
      const before = await state();
      expect(before).toMatchObject({ owner: tool });
      await whole(
        superuser,
        keepViewGrantsSql(['rebuilt']),
        `drop ${kind} rebuilt`,
        create,
        giveViewGrantsSql(['rebuilt']),
      );
      expect(await state()).toEqual(before);
      await run(superuser, `drop ${kind} rebuilt`);
    },
  );

  // Its `relacl` is null then, and says nothing of the rights that its owner has.
  test.each(['view', 'materialized view'])(
    'a %s that nobody granted anything on is still its owner`s to read, whoever rebuilds it',
    async (kind) => {
      const { tool } = database;
      const superuser = database.as();
      const owner = database.as(tool);
      const create = `create ${kind} rebuilt as select 1 as one`;
      const rights = (): Promise<unknown> =>
        superuser.one(
          raw(
            `select pg_get_userbyid(relowner)::text as owner, coalesce(relacl, acldefault('r', relowner))::text as acl from pg_class where relname = 'rebuilt'`,
          ),
        );
      await run(superuser, `grant create on schema public to ${tool}`);
      await run(owner, create);
      const before = await rights();
      for (const by of [superuser, owner]) {
        await whole(
          by,
          keepViewGrantsSql(['rebuilt']),
          `drop ${kind} rebuilt`,
          create,
          giveViewGrantsSql(['rebuilt']),
        );
        expect(await owner.query(raw('select one from rebuilt'))).toEqual([{ one: 1 }]);
        expect(await rights()).toEqual(before);
      }
      await run(superuser, `drop ${kind} rebuilt`, `revoke create on schema public from ${tool}`);
    },
  );

  test('a materialized view of an owner that a policy binds holds that owner`s rows, and so does one over it', async () => {
    const { serving, tool } = database;
    const superuser = database.as();
    const views = (more: string): readonly EntityDescriptionLike[] => [
      entity({}),
      entity({
        name: 'orgs',
        table: 'orgs',
        view: { sql: `select org as id, org from sales${more}`, materialized: true },
      }),
      entity({
        name: 'above',
        table: 'above',
        view: { sql: `select id, org from orgs${more}`, materialized: true },
      }),
    ];
    const step = (more: string, current?: SchemaDescription) =>
      generateMigration({ entities: views(more), current, name: 'views' });
    const first = step('');
    const second = step(' where true', first.snapshot);
    const held = (): Promise<readonly unknown[]> =>
      database
        .as(serving)
        .query(raw('select org, (select string_agg(org, $$ $$) from above) as above from orgs'));
    await run(superuser, ...statementsOf(first.up));
    await run(
      superuser,
      `insert into sales values ('1', 'a'), ('2', 'b')`,
      `alter table sales enable row level security`,
      `create policy own on sales using (org = 'a')`,
      `grant select on sales to ${tool}`,
      `alter table orgs owner to ${tool}`,
      `grant select on orgs, above to ${serving}`,
      'refresh materialized view orgs',
      'refresh materialized view above',
    );
    const own = [{ org: 'a', above: 'a' }];
    expect(await held()).toEqual(own);
    await whole(superuser, ...statementsOf(second.up));
    expect(await held()).toEqual(own);
    await whole(superuser, ...statementsOf(second.down));
    expect(await held()).toEqual(own);
    await run(superuser, 'drop materialized view above, orgs', 'drop table sales');
  });

  // The migrator sees rows the owner does not: two that are one to the index, and one to divide by.
  test('a materialized view and its unique index are made of the rows its owner sees, and no other', async () => {
    const { tool } = database;
    const superuser = database.as();
    const views = (more: string): readonly EntityDescriptionLike[] => [
      entity({}),
      entity({
        name: 'orgs',
        table: 'orgs',
        view: {
          sql: `select 'all'::text as id, org, 1 / (org = 'a')::int as share from sales${more}`,
          materialized: true,
        },
        indexes: [{ name: 'orgs_id_key', columns: ['id'], unique: true, where: null, order: null }],
      }),
    ];
    const step = (more: string, current?: SchemaDescription) =>
      generateMigration({ entities: views(more), current, name: 'views' });
    const first = step('');
    const second = step(' where true', first.snapshot);
    await run(superuser, ...statementsOf(first.up));
    await run(
      superuser,
      `alter table sales enable row level security`,
      `create policy own on sales using (org = 'a')`,
      `grant select on sales to ${tool}`,
      `alter table orgs owner to ${tool}`,
      `insert into sales values ('1', 'a'), ('2', 'b')`,
      'refresh materialized view orgs',
    );
    const held = (): Promise<readonly unknown[]> =>
      superuser.query(
        raw(
          `select org, (select count(*)::int from pg_indexes where indexname = 'orgs_id_key') as indexes from orgs`,
        ),
      );
    for (const script of [second.up, second.down]) {
      await whole(superuser, ...statementsOf(script));
      expect(await held()).toEqual([{ org: 'a', indexes: 1 }]);
    }
    await run(superuser, 'drop materialized view orgs', 'drop table sales');
  });

  // The serving role reads every new relation by default, and a new one is the migrator's at first.
  test.each([false, true])(
    'sent statement by statement, nobody reads a half rebuilt view past the policy (materialized: %p)',
    async (materialized) => {
      const { serving, tool } = database;
      const superuser = database.as();
      const views = (more: string): readonly EntityDescriptionLike[] => [
        entity({}),
        entity({
          name: 'orgs',
          table: 'orgs',
          view: { sql: `select id, org from sales${more}`, ...(materialized && { materialized }) },
        }),
      ];
      const step = (more: string, current?: SchemaDescription) =>
        generateMigration({ entities: views(more), current, name: 'views' });
      const first = step('');
      const second = step(' where true', first.snapshot);
      await run(
        superuser,
        `alter default privileges grant select on tables to ${serving}`,
        ...statementsOf(first.up),
        `alter table sales enable row level security`,
        `create policy own on sales using (org = 'a')`,
        `grant select on sales to ${tool}`,
        `alter table orgs owner to ${tool}`,
        `insert into sales values ('1', 'a'), ('2', 'b')`,
        ...(materialized ? ['refresh materialized view orgs'] : []),
      );
      const reader = database.as(serving);
      const read = (): Promise<unknown> =>
        reader.query(raw('select org from orgs')).then(
          (rows) => rows,
          () => 'refused',
        );
      const own = [{ org: 'a' }];
      expect(await read()).toEqual(own);
      const statements = statementsOf(second.up);
      const outcomes: unknown[] = [];
      for (const statement of statements) {
        outcomes.push(await run(superuser, statement).catch((error) => error.meta?.sqlState));
        const seen = await read();
        expect([statement, JSON.stringify(seen).includes('b"')]).toEqual([statement, false]);
      }
      // And what gives the rights back does so in no other transaction than the one that read them.
      expect(outcomes).toEqual([...statements.slice(1).map(() => undefined), '25000']);
      await run(
        superuser,
        `alter default privileges revoke select on tables from ${serving}`,
        `drop ${materialized ? 'materialized view' : 'view'} orgs`,
        'drop table sales',
      );
    },
  );

  test('what was set on a view is on the rebuilt one before a grant is: its readers read as themselves', async () => {
    const { migrator, serving } = database;
    const views = (more: string): readonly EntityDescriptionLike[] => [
      entity({}),
      entity({ name: 'orgs', table: 'orgs', view: { sql: `select id, org from sales${more}` } }),
      entity({
        name: 'above',
        table: 'above',
        view: { sql: `select id, org from sales${more}`, materialized: true },
      }),
    ];
    const step = (more: string, current?: SchemaDescription) =>
      generateMigration({ entities: views(more), current, name: 'views' });
    const first = step('');
    const second = step(' where true', first.snapshot);
    await run(migrator, ...statementsOf(first.up));
    await run(
      migrator,
      `insert into sales values ('1', 'a'), ('2', 'b')`,
      `alter table sales enable row level security`,
      `create policy own on sales using (org = 'a')`,
      `grant select on sales, orgs to ${serving}`,
      'alter view orgs set (security_invoker = true, security_barrier = true, check_option = local)',
      'alter materialized view above set (fillfactor = 70)',
    );
    const state = async () => {
      const read = await database.as(serving).query<{ org: string }>(raw('select org from orgs'));
      const set = await migrator.query<{ set: string }>(
        raw(
          `select relname || ': ' || array_to_string(reloptions, ', ') as set from pg_class where relname in ('orgs', 'above') order by 1`,
        ),
      );
      return { read: read.map((row) => row.org), set: set.map((row) => row.set) };
    };
    const before = await state();
    expect(before).toEqual({
      read: ['a'],
      set: [
        'above: fillfactor=70',
        'orgs: security_invoker=true, security_barrier=true, check_option=local',
      ],
    });
    for (const script of [second.up, second.down]) {
      await whole(migrator, ...statementsOf(script));
      expect(await state()).toEqual(before);
    }
    await run(migrator, 'drop view orgs', 'drop materialized view above', 'drop table sales');
  });

  describe('a view that becomes a materialized one, and back', () => {
    const over = (materialized: boolean): readonly EntityDescriptionLike[] => [
      entity({}),
      entity({
        name: 'orgs',
        table: 'orgs',
        view: { sql: 'select id, org from sales', ...(materialized ? { materialized } : {}) },
      }),
    ];
    const first = generateMigration({ entities: over(false), name: 'views' });
    const turned = generateMigration({
      entities: over(true),
      current: first.snapshot,
      name: 'materialize',
    });
    const kind = async (): Promise<unknown> =>
      database.migrator.one(
        raw(
          `select relkind::text as kind, array_to_string(reloptions, ', ') as set from pg_class where relname = 'orgs'`,
        ),
      );

    test('keeps what the new kind has of the options, and its grants', async () => {
      const { migrator, serving } = database;
      await run(migrator, ...statementsOf(first.up));
      await run(
        migrator,
        'alter view orgs set (security_barrier = true, security_invoker = false)',
        `grant select on orgs to ${serving}`,
      );
      await whole(migrator, ...statementsOf(turned.up));
      expect(await kind()).toEqual({ kind: 'm', set: null });
      await database.as(serving).query(raw('select org from orgs'));
      await run(migrator, 'alter materialized view orgs set (fillfactor = 70)');
      await whole(migrator, ...statementsOf(turned.down));
      expect(await kind()).toEqual({ kind: 'v', set: null });
      await database.as(serving).query(raw('select org from orgs'));
      await run(migrator, ...statementsOf(first.down));
    });

    test('is refused while its readers read as themselves, and the view is as it was', async () => {
      const { migrator } = database;
      await run(migrator, ...statementsOf(first.up));
      for (const on of ['true', 'on']) {
        await run(migrator, `alter view orgs set (security_invoker = ${on})`);
        const refused = await run(migrator, ...statementsOf(turned.up)).catch((error) => error);
        expect(refused).toMatchObject({ meta: { sqlState: '0A000' } });
        expect(await kind()).toEqual({ kind: 'v', set: `security_invoker=${on}` });
        // The line it prints is the one that lets it on.
        const line = /(alter view .* set \(security_invoker = false\))/.exec(String(refused.cause));
        await run(migrator, line?.[1] ?? '');
      }
      await whole(migrator, ...statementsOf(turned.up));
      expect(await kind()).toEqual({ kind: 'm', set: null });
      await run(migrator, 'drop materialized view orgs', 'drop table sales');
    });
  });

  // Given again it would be the migrator's grant, and outlive a revoke from the one who handed it on.
  test.each(['select', 'select (one)'])(
    'a %s that somebody handed on ends the migration, and names who it is from',
    async (right) => {
      const { migrator, serving, tool } = database;
      const create = 'create view rebuilt as select 1 as one';
      await run(migrator, create, `grant ${right} on rebuilt to ${serving} with grant option`);
      await run(database.as(serving), `grant ${right} on rebuilt to ${tool}`);
      const refused = await run(migrator, keepViewGrantsSql(['rebuilt'])).catch((error) => error);
      expect(refused).toMatchObject({ meta: { sqlState: '0LP01' } });
      expect(String(refused.cause)).toContain(`${serving} handed`);
      // Taken back by who gave it, what is left is the owner's to give again.
      await run(database.as(serving), `revoke ${right} on rebuilt from ${tool}`);
      const session = database.as(database.owner);
      await whole(
        session,
        keepViewGrantsSql(['rebuilt']),
        'drop view rebuilt',
        create,
        giveViewGrantsSql(['rebuilt']),
      );
      await run(database.as(serving), 'select one from rebuilt');
      await run(migrator, 'drop view rebuilt');
    },
  );
});
