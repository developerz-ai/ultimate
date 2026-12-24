// A UNIQUE index nothing declares is a rule, not a leftover: "one live invite per address" is a
// partial unique index somebody wrote by hand. The warning advised dropping it (#1869). These hold
// that it leads with the entity line that keeps the rule, and that the line, pasted, ends it.

import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
// why: Bun has no temp-directory API and no recursive remove.
import { mkdtempSync, rmSync } from 'node:fs';
// why: Bun exposes no tmpdir().
import { tmpdir } from 'node:os';
// why: Bun ships no path joiner.
import { join } from 'node:path';
import type { EntityDescriptionLike, SchemaDescription } from '@ultimat3/db';
import { generateMigration, snapshotOf } from '@ultimat3/db';
import type { SchemaDumpFile } from '@ultimat3/db/schema-dump';
import {
  allOf,
  anyOf,
  boolean,
  clearRegistry,
  entity,
  integer,
  money,
  text,
  timestamp,
  uuid,
} from '@ultimat3/entity';
import { migrationSql } from './db-generate';
import { replaySchema, SCHEMA_DUMP_DIR, writeSchemaDump } from './db-schema-dump';
import { MIGRATIONS_DIR, readMigrations, snapshotFileName } from './migrations';
import type { Finding } from './output';
import { undeclaredIndexFindings } from './schema-dump-drift';
import { indexesEntry } from './schema-dump-drift-entry';

afterAll(() => {
  clearRegistry();
});

const inviteColumns = () => ({
  id: uuid().primaryKey(),
  orgId: uuid(),
  email: text(),
  rank: text().column('order'),
  state: text(),
  seats: integer(),
  live: boolean(),
  fee: money(),
  acceptedAt: timestamp().nullable(),
  revokedAt: timestamp().nullable(),
});

type Indexes = readonly Readonly<Record<string, unknown>>[];

/** The entity as an app holds it, with whatever `indexes:` says. */
const invite = (indexes: Indexes = []): EntityDescriptionLike => {
  clearRegistry();
  const columns = inviteColumns();
  return entity('invite', { table: 'invites', columns, indexes: indexes as never }).$describe();
};

/** The printed `indexes: [...]` line as TypeScript reads it: pasted, never parsed by this test. */
const pasted = (line: string): Indexes =>
  new Function('allOf', 'anyOf', `return ({ ${line} }).indexes`)(allOf, anyOf) as Indexes;

/** The line a fix leads with, without its comment. */
const lineOf = (finding: Finding | undefined): string =>
  (finding?.fix ?? '').split('   # ')[0] ?? '';

let root = '';

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'x-dump-unique-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const recorded = async (stem: string, up: string, snapshot?: SchemaDescription): Promise<void> => {
  await Bun.write(join(root, MIGRATIONS_DIR, `${stem}.sql`), up);
  if (snapshot === undefined) return;
  await Bun.write(join(root, MIGRATIONS_DIR, snapshotFileName(stem)), JSON.stringify(snapshot));
};

const LIVE =
  'CREATE UNIQUE INDEX invites_live_email_key ON public.invites USING btree (email) WHERE (accepted_at IS NULL);';

const dumping = (indexes: readonly string[], table?: string): Promise<unknown> => {
  const files: SchemaDumpFile[] = [
    { path: '05_indexes/invites.sql', content: `-- generated\n\n${indexes.join('\n\n')}\n` },
  ];
  if (table !== undefined) files.push({ path: '04_tables/invites.sql', content: table });
  return writeSchemaDump(root, files);
};

const findings = (entities: readonly EntityDescriptionLike[]): Promise<readonly Finding[]> =>
  undeclaredIndexFindings(root, async () => entities);

describe('unit · a unique index in the dump that no entity declares', () => {
  beforeEach(() => recorded('0001_init', 'select 1;\n', snapshotOf([invite()])));

  test('it is a rule no entity states, and the fix leads with declaring it, never with a drop', async () => {
    await dumping([LIVE]);
    const [finding, ...rest] = await findings([invite()]);
    expect(rest).toEqual([]);
    expect(finding?.code).toBe('X_DB_INDEX_UNDECLARED');
    expect(finding?.at).toBe(`${SCHEMA_DUMP_DIR}/05_indexes/invites.sql`);
    expect(finding?.cause).toContain('unique index "invites_live_email_key" on table "invites"');
    expect(finding?.cause).toContain('it enforces a rule no entity states');
    expect(finding?.cause).toContain('(email) WHERE (accepted_at IS NULL)');
    expect(finding?.cause).not.toContain('nothing asked for');
    expect(finding?.fix).toStartWith(
      "indexes: [{ on: ['email'], unique: true, where: (c) => c.acceptedAt.isNull() }]   # ",
    );
    expect(finding?.fix).toContain(
      "add this entry to entity('invite'), then x db gen 'declare invites_live_email_key'",
    );
    expect(finding?.fix).not.toMatch(/drop index/i);
  });

  test('a rule this dump cannot spell as an entry is stated and kept, never dropped', async () => {
    await dumping([
      'CREATE UNIQUE INDEX invites_org_email_key ON public.invites USING btree (org_id, lower(email));',
    ]);
    const [finding] = await findings([invite()]);
    expect(finding?.cause).toContain('(org_id, lower(email))');
    expect(finding?.fix).toStartWith('x entities show invite --json   # ');
    expect(finding?.fix).toContain('leave "invites_org_email_key" in place');
    expect(finding?.fix).not.toMatch(/drop index/i);
  });

  test('beside a declared index of the same keys and rows it is a copy, and only then a drop', async () => {
    const own = LIVE.replace('invites_live_email_key', 'invites_email_0a1b2c3d_key');
    const named: EntityDescriptionLike = {
      ...invite(),
      indexes: [
        {
          name: 'invites_email_0a1b2c3d_key',
          columns: ['email'],
          unique: true,
          where: 'accepted_at is null',
          order: null,
        },
      ],
    };
    await dumping([LIVE, own]);
    const [copy, ...rest] = await findings([named]);
    expect(rest).toEqual([]);
    expect(copy?.cause).toContain('a copy of "invites_email_0a1b2c3d_key"');
    expect(copy?.fix).toStartWith('DROP INDEX CONCURRENTLY IF EXISTS "invites_live_email_key";');

    // Two copies nothing declares: dropping either on the other's word would end with neither.
    const both = await findings([invite()]);
    expect(both).toHaveLength(2);
    for (const one of both) expect(one.fix).toStartWith('indexes: [');

    // The same keys over other rows is another rule.
    await dumping([LIVE, own.replace(' WHERE (accepted_at IS NULL)', '')]);
    expect((await findings([named]))[0]?.fix).toStartWith('indexes: [');
  });

  test('a UNIQUE constraint or the primary key over the same columns makes it a copy too', async () => {
    const table =
      'create table "invites" (\n  "email" text not null,\n  constraint "invites_email_key" UNIQUE (email),\n  constraint "invites_pkey" PRIMARY KEY (id)\n);\n';
    const on = (keys: string): string =>
      `CREATE UNIQUE INDEX invites_by_hand ON public.invites USING btree (${keys});`;
    await dumping([on('email')], table);
    expect((await findings([invite()]))[0]?.cause).toContain('a copy of "invites_email_key"');
    await dumping([on('id')], table);
    expect((await findings([invite()]))[0]?.cause).toContain('a copy of "invites_pkey"');
    await dumping([on('email DESC')], table);
    expect((await findings([invite()]))[0]?.fix).toStartWith('indexes: [');
  });

  test('on a table no entity declares there is no entry to add: the index is kept', async () => {
    await dumping([LIVE]);
    const [finding] = await findings([]);
    expect(finding?.cause).toContain('it enforces a rule no entity states');
    expect(finding?.fix).toStartWith('x entities list --json   # none is over table "invites"');
    expect(finding?.fix).toContain('leave "invites_live_email_key" in place');
    expect(finding?.fix).not.toMatch(/drop index/i);
  });

  test('a plain index still leads with its drop', async () => {
    await dumping(['CREATE INDEX invites_state_idx ON public.invites USING btree (state);']);
    const [finding] = await findings([invite()]);
    expect(finding?.cause).toContain('every write maintains an index nothing asked for');
    expect(finding?.fix).toStartWith('DROP INDEX CONCURRENTLY IF EXISTS "invites_state_idx";');
  });
});

describe('unit · the entity line a unique index definition becomes', () => {
  test.each([
    ['(email)', "{ on: ['email'], unique: true }"],
    ['("order", org_id)', "{ on: ['rank', 'orgId'], unique: true }"],
    ['(org_id DESC, email DESC)', "{ on: ['orgId', 'email'], unique: true, order: 'desc' }"],
    ['(org_id, email DESC)', "{ on: ['orgId', 'email'], unique: true, orders: [null, 'desc'] }"],
    ['(email) INCLUDE (state)', "{ on: ['email'], unique: true, include: ['state'] }"],
    ['(lower(email))', "{ on: ['email'], unique: true, expression: 'lower(email)' }"],
    [
      '((((org_id)::text || email)))',
      "{ on: ['orgId', 'email'], unique: true, expression: '((org_id)::text || email)' }",
    ],
    ['(email) WHERE live', "{ on: ['email'], unique: true, where: (c) => c.live.isTrue() }"],
    [
      "(email) WHERE (state = 'it''s'::text)",
      `{ on: ['email'], unique: true, where: (c) => c.state.eq("it's") }`,
    ],
    [
      '(email) WHERE (seats >= 3)',
      "{ on: ['email'], unique: true, where: (c) => c.seats.atLeast(3) }",
    ],
    [
      '(email) WHERE (((accepted_at IS NULL) OR (revoked_at IS NOT NULL)) AND live)',
      "{ on: ['email'], unique: true, where: (c) => allOf(anyOf(c.acceptedAt.isNull(), c.revokedAt.isNotNull()), c.live.isTrue()) }",
    ],
  ])('%s', (definition, entry) => {
    expect(indexesEntry(`USING btree ${definition}`, invite())).toBe(entry);
  });

  test.each([
    ['two keys, one an expression', '(org_id, lower(email))'],
    ['NULLS NOT DISTINCT', '(email) NULLS NOT DISTINCT'],
    ['NULLS FIRST', '(email NULLS FIRST)'],
    ['an operator class', '(email text_pattern_ops)'],
    ['a collation', '(email COLLATE "C")'],
    ['an expression with an operator class', '(lower(email) text_pattern_ops)'],
    ['a storage option', "(email) WITH (fillfactor='70')"],
    ['a predicate outside the entity vocabulary', "(email) WHERE (state = ANY (ARRAY['a'::text]))"],
    ['an enum operand', "(email) WHERE (state = 'a'::invite_state)"],
    [
      'half a predicate it can read',
      "(email) WHERE ((accepted_at IS NULL) AND (state ~ '^a'::text))",
    ],
    ['a column the entity does not declare', '(legacy_code)'],
    ['a part of a money column', '(fee_minor)'],
    ['text cut inside a quote', "(email) WHERE (state = 'a"],
  ])('%s is not guessed at', (_why, definition) => {
    expect(indexesEntry(`USING btree ${definition}`, invite())).toBeUndefined();
  });
});

// The whole path, on the embedded database: rules written by hand, the lines this check prints,
// pasted into the entity, generated and replayed. Every old name is then a copy the next run says to
// drop, and dropping them ends the warning with every rule still held.
test('the printed lines, pasted and generated, hold every rule and end the warning', async () => {
  const BY_HAND = [
    'create unique index invites_live_email_key on invites (lower(email)) where accepted_at is null and revoked_at is null;',
    "create unique index invites_one_pending on invites (org_id, email desc) where state = 'pending';",
    'create unique index invites_org_seat on invites (org_id, seats) include (state) where live;',
    // The name an entity gives it: declared in place, with nothing left to drop.
    'create unique index invites_org_id_state_key on invites (org_id, state);',
  ];
  const initial = generateMigration({ entities: [invite()], name: 'initial', now: new Date(0) });
  await recorded(initial.id, migrationSql(initial), initial.snapshot);
  await recorded('19700101000001_rules', `${BY_HAND.join('\n')}\n-- down\nselect 1;\n`);
  const refresh = async (): Promise<string> => {
    const { files } = await replaySchema(await readMigrations(root));
    await writeSchemaDump(root, files);
    return files.find((file) => file.path === '05_indexes/invites.sql')?.content ?? '';
  };

  await refresh();
  const first = await findings([invite()]);
  expect(first).toHaveLength(BY_HAND.length);
  const declared = invite(first.flatMap((finding) => pasted(lineOf(finding))));

  const generated = generateMigration({
    entities: [declared],
    current: initial.snapshot,
    name: 'declare the rules',
    now: new Date(2_000),
  });
  await recorded(generated.id, migrationSql(generated), generated.snapshot);
  await refresh();
  const second = await findings([declared]);
  expect(second.map((finding) => finding.cause.match(/index "([^"]+)"/)?.[1])).toEqual([
    'invites_live_email_key',
    'invites_one_pending',
    'invites_org_seat',
  ]);
  const drops = second.map(lineOf);
  for (const drop of drops) expect(drop).toStartWith('DROP INDEX CONCURRENTLY IF EXISTS "');

  await recorded(
    '19700101000005_copies',
    `-- transaction: false\n${drops.join('\n')}\n-- down\nselect 1;\n`,
  );
  const last = await refresh();
  expect(await findings([declared])).toEqual([]);
  expect(last.match(/CREATE UNIQUE INDEX/g)).toHaveLength(BY_HAND.length);
}, 120_000);
