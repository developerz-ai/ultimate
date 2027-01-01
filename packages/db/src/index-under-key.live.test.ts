// A unique index under a foreign key, replaced by the real runner while other connections write. The
// rows that both rules refuse are sent the whole time: one that got in, at any moment, would be the
// gap that dropping the key, or the index, on its own would open.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { probeDatabaseName } from '@ultimat3/core';
import { type PostgresClient, postgresClient } from './client';
import { checkDrift } from './drift';
import type { EntityDescriptionLike, IndexDescriptionLike } from './entity-shape';
import { type GeneratedMigration, generateMigration, snapshotOf } from './generate';
import { type Migration, migrate, rollback } from './migrate';
import { AT, tableOf, textColumn } from './rolling-fixture';
import { raw } from './sql';
import { sqlState } from './sqlstate';
import { statementsOf } from './statement-split';

const url = Bun.env['TEST_DATABASE_URL'];
const hasPostgres = typeof url === 'string' && url.length > 0;
const SCRATCH = probeDatabaseName('ult_underkey');

const OLD: IndexDescriptionLike = {
  name: 'posts_a_key',
  columns: ['a'],
  unique: true,
  where: null,
  order: null,
};
const posts = (index: IndexDescriptionLike): EntityDescriptionLike =>
  tableOf('posts', [textColumn('a'), textColumn('z')], { indexes: [index] });
const tags = tableOf('tags', [{ ...textColumn('c'), references: 'posts.a' }]);

describe.skipIf(!hasPostgres)('live · a unique index under a foreign key, replaced online', () => {
  let admin: PostgresClient;
  let client: PostgresClient;

  beforeAll(async () => {
    admin = postgresClient({ url: url ?? '' });
    await admin.execute(raw(`create database "${SCRATCH}"`));
    const scoped = new URL(url ?? '');
    scoped.pathname = `/${SCRATCH}`;
    client = postgresClient({ url: scoped.toString() });
  });

  // Every table any test here makes: one left behind stands in the way of the next, in any order.
  beforeEach(async () => {
    await client.execute(raw('drop table if exists tags, old_tags, posts, x_migrations'));
  });

  afterAll(async () => {
    await client.close();
    await admin.execute(raw(`drop database "${SCRATCH}" with (force)`));
    await admin.close();
  });

  // The NOT VALID cases leave old_tags referencing posts even after rollback.
  beforeEach(async () => {
    await client.execute(raw('drop table if exists tags, old_tags, posts, x_migrations'));
  });

  for (const [name, next] of [
    ['another name', { ...OLD, name: 'posts_a_wide_key', include: ['z'] }],
    ['its own name', { ...OLD, include: ['z'] }],
  ] as const) {
    test(`under ${name}: no orphan and no duplicate gets in, forwards or back`, async () => {
      const shipped: Migration[] = [];
      const ship = async (generated: GeneratedMigration): Promise<number> => {
        const steps = [
          generated,
          ...(generated.followUp === undefined ? [] : [generated.followUp]),
        ];
        shipped.push(...steps);
        await migrate({ migrations: shipped, client, appVersion: 'test' });
        return steps.length;
      };
      await ship(generateMigration({ entities: [posts(OLD), tags], name: 'init', now: AT }));
      await client.execute(
        raw(
          `insert into posts (id, a) select gen_random_uuid(), 'p' || n from generate_series(1, 20000) n`,
        ),
      );
      await client.execute(
        raw(
          `insert into tags (id, c) select gen_random_uuid(), 'p' || n from generate_series(1, 20000) n`,
        ),
      );

      const answers = new Map<string, number>();
      let writing = true;
      const send = async (statement: string): Promise<void> => {
        while (writing) {
          const answer = await client.execute(raw(statement)).then(
            () => 'taken',
            (error: unknown) => sqlState(error) ?? 'uncoded',
          );
          answers.set(answer, (answers.get(answer) ?? 0) + 1);
        }
      };
      const writers = [
        send(`insert into tags (id, c) values (gen_random_uuid(), 'nobody')`),
        send(`insert into posts (id, a) values (gen_random_uuid(), 'p1')`),
      ];
      let steps = 0;
      try {
        steps = await ship(
          generateMigration({
            entities: [posts(next), tags],
            current: snapshotOf([posts(OLD), tags]),
            name: 'wide',
            now: new Date(AT.getTime() + 60_000),
          }),
        );
        expect((await checkDrift({ migrations: shipped, client })).differences).toEqual([]);
        await rollback({ migrations: shipped, client, steps });
      } finally {
        writing = false;
        await Promise.all(writers);
      }
      expect([...answers.keys()].sort()).toEqual(['23503', '23505']);
      const key = await client.one<{ index: string; valid: boolean }>(
        raw(
          `select conindid::regclass::text as index, convalidated as valid from pg_constraint where conname = 'tags_c_fkey'`,
        ),
      );
      expect(key).toEqual({ index: 'posts_a_key', valid: true });
    }, 60_000);
  }

  // Neither is in any record: what the database calls a key, and which of two indexes it stands on.
  test.each([
    [
      'of a name a hand gave it',
      'alter table tags rename constraint tags_c_fkey to fk_legacy',
      'id',
    ],
    [
      'made before its column was the primary key',
      'alter table posts drop constraint posts_pkey, add constraint posts_pkey primary key (a)',
      'a',
    ],
  ])('a key %s moves, and back', async (_name, byHand, key) => {
    const standing = async () =>
      (
        await client.query<{ readonly name: string; readonly index: string; readonly ok: boolean }>(
          raw(
            `select conname as name, conindid::regclass::text as index, convalidated as ok from pg_constraint where contype = 'f'`,
          ),
        )
      )[0];
    const init = generateMigration({ entities: [posts(OLD), tags], name: 'init', now: AT });
    await migrate({ migrations: [init], client, appVersion: 'test' });
    await client.execute(raw(byHand));
    const before = await standing();
    expect(before?.index).toBe('posts_a_key');
    const wide = { ...OLD, name: 'posts_a_wide_key', include: ['z'] };
    const at = (index: IndexDescriptionLike) => ({ ...posts(index), primaryKey: [key] });
    const change = generateMigration({
      entities: [at(wide), tags],
      current: snapshotOf([at(OLD), tags]),
      name: 'wide',
      now: new Date(AT.getTime() + 60_000),
    });
    const shipped = [init, change, ...(change.followUp === undefined ? [] : [change.followUp])];
    await migrate({ migrations: shipped, client, appVersion: 'test' });
    // Off the old index a key takes the older of what is left: the primary key's, where it has one.
    const index = key === 'a' ? 'posts_pkey' : 'posts_a_wide_key';
    expect(await standing()).toEqual({ name: before?.name ?? '', index, ok: true });
    await rollback({ migrations: shipped, client, steps: shipped.length - 1 });
    expect(await standing()).toMatchObject({ name: before?.name ?? '', ok: true });
  });

  // Added by hand over rows that break it, for the new ones alone: to validate it is to be refused.
  describe.each([
    ['on the primary key’s index', 'a', 'posts_pkey'],
    ['on the index that leaves', 'id', 'posts_a_key'],
  ])('a key left NOT VALID by hand, %s, stays so', (_name, key, index) => {
    const at = (each: IndexDescriptionLike) => ({ ...posts(each), primaryKey: [key] });
    // Whatever somebody wrote on a key is theirs, and says nothing to a migration.
    const said = '[x db migrate validates this key] since 2019';
    const legacy = { name: 'legacy', index, ok: false, said };
    const keys = async () => {
      const rows = await client.query<{ readonly name: string }>(
        raw(
          `select conname as name, conindid::regclass::text as index, convalidated as ok, obj_description(oid, 'pg_constraint') as said from pg_constraint where contype = 'f' order by conname`,
        ),
      );
      return Object.fromEntries(rows.map((row) => [row.name, row]));
    };

    test.each([
      ['in one go', 0],
      ['when the step stopped before its last statement and ran again', 1],
    ])('%s, and back', async (_how, unsent) => {
      const entities = [at(OLD), tags];
      const init = generateMigration({ entities, name: 'init', now: AT });
      await migrate({ migrations: [init], client, appVersion: 'test' });
      for (const statement of [
        'create table old_tags (c text)',
        `insert into old_tags values ('gone')`,
        'alter table old_tags add constraint legacy foreign key (c) references posts (a) not valid',
        `comment on constraint legacy on old_tags is '${said}'`,
        `comment on constraint tags_c_fkey on tags is 'ours [x db migrate validates this key] '`,
      ]) {
        await client.execute(raw(statement));
      }
      const before = await keys();
      expect(before['legacy']).toEqual(legacy);
      const change = generateMigration({
        entities: [at({ ...OLD, include: ['z'] }), tags],
        current: snapshotOf(entities),
        name: 'wide',
        now: new Date(AT.getTime() + 60_000),
      });
      // What a migrator that was killed there leaves behind, its ledger without the step.
      const sent = statementsOf(change.up);
      for (const one of unsent === 0 ? [] : sent.slice(0, -unsent)) await client.execute(raw(one));
      if (unsent > 0) expect((await keys())['tags_c_fkey']).toMatchObject({ ok: key === 'a' });

      const shipped = [init, change];
      await migrate({ migrations: shipped, client, appVersion: 'test' });
      expect(await keys()).toEqual(before);
      const orphan = await client.execute(raw(`insert into old_tags values ('nobody')`)).then(
        () => 'taken',
        (error: unknown) => sqlState(error),
      );
      expect(orphan).toBe('23503');
      await rollback({ migrations: shipped, client, steps: 1 });
      expect(await keys()).toEqual(before);
    });
  });
});
