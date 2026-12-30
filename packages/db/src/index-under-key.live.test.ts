// A unique index under a foreign key, replaced by the real runner while other connections write. The
// rows that both rules refuse are sent the whole time: one that got in, at any moment, would be the
// gap that dropping the key, or the index, on its own would open.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { probeDatabaseName } from '@ultimat3/core';
import { type PostgresClient, postgresClient } from './client';
import { checkDrift } from './drift';
import type { EntityDescriptionLike, IndexDescriptionLike } from './entity-shape';
import { type GeneratedMigration, generateMigration, snapshotOf } from './generate';
import { type Migration, migrate, rollback } from './migrate';
import { AT, tableOf, textColumn } from './rolling-fixture';
import { raw } from './sql';
import { sqlState } from './sqlstate';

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

  afterAll(async () => {
    await client.close();
    await admin.execute(raw(`drop database "${SCRATCH}" with (force)`));
    await admin.close();
  });

  for (const [name, next] of [
    ['another name', { ...OLD, name: 'posts_a_wide_key', include: ['z'] }],
    ['its own name', { ...OLD, include: ['z'] }],
  ] as const) {
    test(`under ${name}: no orphan and no duplicate gets in, forwards or back`, async () => {
      await client.execute(raw('drop table if exists tags, posts, x_migrations'));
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
});
