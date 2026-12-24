// A NOT NULL column added with no default, generated and APPLIED on the real embedded engine, then
// checked the way `x db migrate`, `x db reset` and `bun run setup` check it: `checkDrift` after the
// run. Before the contract was generated, a FRESH database failed that check forever — the expand
// file's snapshot claimed NOT NULL over a nullable `add column` — with a `psql` fix that an
// embedded database (no `DATABASE_URL`) cannot even run.

import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { checkDrift } from './drift';
import type { ColumnDescriptionLike, EntityDescriptionLike } from './entity-shape';
import { DbError } from './errors';
import { type GeneratedMigration, generateMigration } from './generate';
import { type Migration, migrate } from './migrate';
import { pgliteClient } from './pglite';
import { raw, sql } from './sql';

const PGLITE_BOOT_MS = 30_000;

const column = (
  name: string,
  overrides: Partial<ColumnDescriptionLike> = {},
): ColumnDescriptionLike => ({
  property: name,
  column: name,
  kind: 'text',
  notNull: false,
  primaryKey: false,
  unique: false,
  hasDefault: false,
  check: null,
  references: null,
  ...overrides,
});

const posts = (...extra: readonly ColumnDescriptionLike[]): EntityDescriptionLike => ({
  name: 'NnPost',
  table: 'nn_posts',
  primaryKey: ['id'],
  columns: [column('id', { kind: 'integer', primaryKey: true, notNull: true }), ...extra],
  indexes: [],
});

/** Every file one generation writes, in apply order, each with the snapshot it records. */
const files = (generated: GeneratedMigration): readonly Migration[] =>
  [generated, ...(generated.followUp === undefined ? [] : [generated.followUp])].map((each) => ({
    id: each.id,
    name: each.name,
    up: each.up,
    down: each.down,
    snapshot: each.snapshot,
  }));

const initial = generateMigration({
  entities: [posts()],
  current: { tables: [] },
  name: 'initial',
  now: new Date('2026-11-17T10:00:00.000Z'),
});
const added = generateMigration({
  entities: [posts(column('summary', { notNull: true }))],
  current: initial.snapshot,
  name: 'record summary',
  now: new Date('2026-11-17T11:00:00.000Z'),
});
const migrations = [...files(initial), ...files(added)];

const client = pgliteClient();

afterAll(async () => {
  await client.close();
});

beforeEach(async () => {
  await client.execute(raw('drop table if exists "nn_posts", "x_migrations" cascade'));
}, PGLITE_BOOT_MS);

const nullable = async (): Promise<boolean | undefined> =>
  (
    await client.one<{ nullable: boolean }>(
      sql`select is_nullable = 'YES' as nullable from information_schema.columns
          where table_name = 'nn_posts' and column_name = 'summary'`,
    )
  )?.nullable;

/** `run` as the environment `x db migrate` has: development with no `DATABASE_URL`, or neither. */
async function inEnv<T>(env: Record<string, string | undefined>, run: () => Promise<T>) {
  const held = Object.keys(env).map((key) => [key, Bun.env[key]] as const);
  const put = (key: string, value: string | undefined): void => {
    if (value === undefined) delete Bun.env[key];
    else Bun.env[key] = value;
  };
  for (const [key, value] of Object.entries(env)) put(key, value);
  try {
    return await run();
  } finally {
    for (const [key, value] of held) put(key, value);
  }
}

const EMBEDDED = { ULTIMATE_ENV: 'development', DATABASE_URL: undefined };
const DEPLOYED = { ULTIMATE_ENV: 'production', DATABASE_URL: 'postgres://db.internal/app' };

describe('a required column added with no default · the embedded database', () => {
  test(
    'the refusal names the column and a line that runs where it is printed',
    async () => {
      const refusal = async (env: Record<string, string | undefined>) => {
        await client.execute(raw('drop table if exists "nn_posts", "x_migrations" cascade'));
        await migrate({ migrations: files(initial), appVersion: 'test', client });
        await client.execute(raw('insert into "nn_posts" ("id") values (1)'));
        const error = await inEnv(env, () =>
          migrate({ migrations, appVersion: 'test', client, production: false }).then(
            () => undefined,
            (thrown: unknown) => thrown,
          ),
        );
        if (!(error instanceof DbError)) return expect.unreachable('the migration was applied');
        return error;
      };
      const embedded = await refusal(EMBEDDED);
      expect(embedded.code).toBe('X_DB_STATEMENT_FAILED');
      expect(embedded.cause).toContain('"nn_posts"."summary" required');
      expect(embedded.meta).toMatchObject({ sqlState: '23514', table: 'nn_posts' });
      // Two commands a shell runs as they stand; everything after the # is for a reader.
      expect(embedded.fix.split('#')[0]?.trim()).toBe('x stop --json && x db reset');
      expect(embedded.fix).toContain(
        'update "nn_posts" set "summary" = <value> where "summary" is null;',
      );
      expect(embedded.fix).toContain(`packages/db/migrations/${added.followUp?.id}.sql`);

      const deployed = await refusal(DEPLOYED);
      expect(deployed.fix).toStartWith(
        `psql "$DATABASE_URL" -c 'update "nn_posts" set "summary" = <value> where "summary" is null'`,
      );
    },
    PGLITE_BOOT_MS,
  );

  test(
    'a name that would end the quoting of the printed line is left out of it',
    async () => {
      const table = "nn_x';id;'";
      const entity = (...extra: readonly ColumnDescriptionLike[]) => ({
        ...posts(...extra),
        table,
      });
      const stamp = { now: new Date('2026-11-17T12:00:00.000Z') };
      const first = generateMigration({
        entities: [entity()],
        current: { tables: [] },
        name: 'quoted',
        ...stamp,
      });
      const second = generateMigration({
        entities: [entity(column('summary', { notNull: true }))],
        current: first.snapshot,
        name: 'quoted summary',
        now: new Date('2026-11-17T13:00:00.000Z'),
      });
      await client.execute(raw(`drop table if exists "${table}"`));
      await migrate({ migrations: files(first), appVersion: 'test', client });
      await client.execute(raw(`insert into "${table}" ("id") values (1)`));
      const error = await inEnv(DEPLOYED, () =>
        migrate({
          migrations: [...files(first), ...files(second)],
          appVersion: 'test',
          client,
        }).then(
          () => undefined,
          (thrown: unknown) => thrown,
        ),
      );
      await client.execute(raw(`drop table if exists "${table}"`));
      if (!(error instanceof DbError)) return expect.unreachable('the migration was applied');
      expect(error.meta).toMatchObject({ sqlState: '23514', table });
      expect(error.fix).not.toContain(';id;');
      expect(error.fix).toContain('update "<table>" set "summary" = <value>');
    },
    PGLITE_BOOT_MS,
  );

  test(
    'any other statement a server refuses names psql only where there is a URL for it',
    async () => {
      const fixIn = (env: Record<string, string | undefined>) =>
        inEnv(env, () =>
          client.execute(raw('select 1 / 0')).then(
            () => '',
            (error: unknown) => (error as DbError).fix,
          ),
        );
      expect(await fixIn(EMBEDDED)).toStartWith('x errors explain X_DB_STATEMENT_FAILED --json');
      expect(await fixIn(DEPLOYED)).toStartWith('psql "$DATABASE_URL"');
    },
    PGLITE_BOOT_MS,
  );

  test(
    'a fresh database migrates to a clean drift check, the column NOT NULL',
    async () => {
      await migrate({ migrations, appVersion: 'test', client });
      expect(await checkDrift({ migrations, client })).toEqual({ ok: true, differences: [] });
      expect(await nullable()).toBe(false);
    },
    PGLITE_BOOT_MS,
  );

  test(
    'a NULL row stops the contract; backfilled, the next migrate finishes it and drift is clean',
    async () => {
      await migrate({ migrations: files(initial), appVersion: 'test', client });
      await client.execute(raw('insert into "nn_posts" ("id") values (1)'));
      const refused = await migrate({ migrations, appVersion: 'test', client }).then(
        () => 'applied',
        (error: unknown) => (error as { code?: string }).code ?? 'uncoded',
      );
      expect(refused).not.toBe('applied');
      // The expand step committed; its snapshot says nullable, so the half-way database is not drift.
      expect(await nullable()).toBe(true);
      await client.execute(
        raw(`update "nn_posts" set "summary" = 'filled' where "summary" is null`),
      );
      await migrate({ migrations, appVersion: 'test', client });
      expect(await checkDrift({ migrations, client })).toEqual({ ok: true, differences: [] });
      expect(await nullable()).toBe(false);
    },
    PGLITE_BOOT_MS,
  );
});
