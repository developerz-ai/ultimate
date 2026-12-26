// A right granted on a view by another session while a migration rebuilds it: refused aloud, never
// given to the view that is about to go. Skips unless `TEST_DATABASE_URL`.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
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

describe.skipIf(!hasPostgres)('live · postgres · a grant beside a view that is rebuilt', () => {
  let database: PartitionDatabase;
  beforeAll(async () => {
    database = await openPartitionDatabase(url ?? '');
  });
  afterAll(() => database?.close());

  test.each(['view', 'materialized view'])(
    'one on the %s waits for the migration, and then fails',
    async (kind) => {
      const { migrator, tool } = database;
      const other = database.as();
      const create = `create ${kind} rebuilt as select 1 as one`;
      await run(migrator, create);
      const outcome = await startedWhileHeld(
        database,
        [keepViewGrantsSql(['rebuilt'])],
        () => run(other, `grant select on rebuilt to ${tool}`),
        [`drop ${kind} rebuilt`, create, giveViewGrantsSql(['rebuilt'])],
      );
      expect(outcome).toMatchObject({ meta: { sqlState: 'XX000' } });
      // Made again, as its error asks, it is on the view that is there.
      await run(other, `grant select on rebuilt to ${tool}`);
      await run(database.as(tool), 'select one from rebuilt');
      await run(migrator, `drop ${kind} rebuilt`);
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
      await run(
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

  test('a materialized view of an owner that a policy binds holds that owner`s rows, and so does one over it', async () => {
    const { serving, tool } = database;
    const superuser = database.as();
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
    await run(superuser, 'begin', ...statementsOf(second.up), 'commit');
    expect(await held()).toEqual(own);
    await run(superuser, 'begin', ...statementsOf(second.down), 'commit');
    expect(await held()).toEqual(own);
    await run(superuser, 'drop materialized view above, orgs', 'drop table sales');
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
      await run(session, keepViewGrantsSql(['rebuilt']), 'drop view rebuilt', create);
      await run(session, giveViewGrantsSql(['rebuilt']));
      await run(database.as(serving), 'select one from rebuilt');
      await run(migrator, 'drop view rebuilt');
    },
  );
});
