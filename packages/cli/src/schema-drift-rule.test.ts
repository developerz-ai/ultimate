// A rule the newest migration records and no entity declares any more: a check, a foreign key, a
// unique index. The fix led with `x db gen 'drop …'`, which deletes it (#1869's trap). These run
// both halves of every fix printed: the declaration, put back, ends the drift; the drop, for a rule
// removed on purpose, generates it and ends the drift too.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
// why: Bun ships no path joiner.
import { join } from 'node:path';
import { snapshotOf } from '@ultimat3/db';
import {
  allOf,
  anyOf,
  bigint,
  boolean,
  clearRegistry,
  entity,
  enumerated,
  iff,
  integer,
  invariant,
  money,
  registeredEntities,
  text,
  timestamp,
  url,
  uuid,
} from '@ultimat3/entity';
import { type TempTree, tempTree } from '@ultimat3/testing';
import { generateAppMigration } from './db-generate';
import { MIGRATIONS_DIR, snapshotFileName } from './migrations';
import type { Finding } from './output';
import { checkSnapshotDrift } from './schema-drift';

type Parts = Readonly<Record<string, unknown>>;

const inviteColumns = (): Parts => ({
  id: uuid().primaryKey(),
  orgId: uuid(),
  inviterId: uuid().nullable(),
  email: text(),
  link: text(),
  state: text(),
  rank: text().column('order'),
  seats: integer(),
  weight: bigint(),
  live: boolean(),
  fee: money(),
  acceptedAt: timestamp().nullable(),
});

const described = () => registeredEntities().map((entry) => entry.describe());

/** The app's entities, registered: two targets and one invite, with `parts` over its columns. */
function declare(columns: Parts = {}, rest: Parts = {}): void {
  clearRegistry();
  const owner = { id: uuid().primaryKey(), ...(scoped ? { orgId: uuid() } : {}) };
  const member = entity('member', { table: 'members', columns: owner } as never);
  scope = { allOf, anyOf, iff, invariant, enumerated, text, member };
  const held = { ...inviteColumns(), ...columns };
  entity('invite', { table: 'invites', columns: held, ...rest } as never);
}

/** `orgId` on both ends makes a reference composite, and gives its target an index of its own. */
let scoped = false;
let scope: Parts = {};
let tree: TempTree;
let root = '';

beforeEach(() => {
  scoped = false;
  tree = tempTree('x-drift-rule-');
  root = tree.path;
});

afterEach(async () => {
  clearRegistry();
  await tree.dispose();
});

const run = (code: string, names: Parts): unknown =>
  new Function(...Object.keys(names), `return ${code}`)(...Object.values(names));

/** The app with one line put in it, on `property` when it is a column's: as TypeScript reads it. */
function put(line: string, property?: string): void {
  declare();
  if (property === undefined) {
    declare({}, run(`({ ${line} })`, scope) as Parts);
    return;
  }
  const column = line.startsWith('.')
    ? run(`of${line}`, { ...scope, of: inviteColumns()[property] })
    : run(line, scope);
  declare({ [property]: column });
}

const ID = '20200101000000_init';

async function record(): Promise<void> {
  await Bun.write(join(root, MIGRATIONS_DIR, `${ID}.sql`), 'select 1;\n');
  const snapshot = JSON.stringify(snapshotOf(described()), null, 2);
  await Bun.write(join(root, MIGRATIONS_DIR, snapshotFileName(ID)), snapshot);
}

const drift = (): Promise<readonly Finding[]> => checkSnapshotDrift(root, async () => described());

/** A fix as its reader takes it: the edit, the column it goes on, and the drop named second. */
function halves(finding: Finding | undefined) {
  const [edit = '', said = ''] = (finding?.fix ?? '').split('   # ');
  return {
    edit,
    property: /^(?:on|as the type of) (\w+) in entity\('invite'\)/.exec(said)?.[1],
    drop: /Removed on purpose[^:]*: x db gen '([^']*)'$/.exec(said)?.[1] ?? '',
  };
}

/** What the entity said, the column it was on, and what the cause must say of it. */
const RULES: readonly (readonly [string, string | undefined, string])[] = [
  ["enumerated(['open', \"won't\"])", 'state', "state in ('open', 'won''t')"],
  ['text({ max: 80 })', 'email', 'char_length(email) <= 80'],
  ['.references(() => member.id)', 'inviterId', '"inviter_id" names a row of "members"'],
  [
    ".references(() => member.id, { onDelete: 'set null' })",
    'inviterId',
    '"inviter_id" names a row of "members"',
  ],
  ["indexes: [{ on: ['email'], unique: true }]", undefined, 'one row per (email)'],
  [
    "indexes: [{ on: ['orgId', 'rank'], unique: true, order: 'desc' }]",
    undefined,
    'one row per (org_id DESC, order DESC)',
  ],
  [
    "indexes: [{ on: ['email'], unique: true, where: (c) => allOf(c.acceptedAt.isNull(), c.state.eq('open')) }]",
    undefined,
    "one row per (email) WHERE (accepted_at is null) and (state = 'open')",
  ],
  [
    "indexes: [{ on: ['email'], unique: true, expression: 'lower(email)' }]",
    undefined,
    'one row per (lower(email))',
  ],
  [
    "invariants: (c) => [invariant('one_per_org', c.unique(['orgId', 'email']))]",
    undefined,
    'one row per (org_id, email)',
  ],
  ...[
    ['c.email.trimmed().minLength(1)', 'char_length(btrim(email)) >= 1'],
    ["c.email.contains('@')", "position('@' in email) > 0"],
    ['c.link.matches(/^[A-Z]+\\/[a-z\'"]+$/i)', 'link ~*'],
    ['c.seats.atLeast(-1)', 'seats >= -1'],
    ['c.fee.minor.atLeast(0)', 'fee_minor >= 0'],
    ['c.fee.currency.eq(c.rank)', 'fee_currency = order'],
    ['c.state.eq("it\'s")', "state = 'it''s'"],
    ['c.live.isTrue()', 'live'],
    [
      "iff(c.state.eq('accepted'), c.acceptedAt.isNotNull())",
      "(state = 'accepted') = (accepted_at is not null)",
    ],
    [
      'anyOf(c.live.isTrue(), allOf(c.seats.eq(0), c.acceptedAt.isNull()))',
      '(live) or ((seats = 0) and (accepted_at is null))',
    ],
  ].map(
    ([expression, sql]) =>
      [`invariants: (c) => [invariant('stays_so', ${expression})]`, undefined, sql ?? ''] as const,
  ),
];

describe('unit · a rule a migration records and no entity declares any more', () => {
  test.each(RULES)('%s', async (line, property, words) => {
    put(line, property);
    await record();
    expect(await drift()).toEqual([]);

    declare();
    const found = await drift();
    expect(found.map((finding) => finding.cause).join('\n')).toContain(words);
    // A reference takes an index with it, and one `x db gen` drops both: each leads with the rule.
    for (const finding of found) {
      expect(finding.code).toBe('X_DB_SCHEMA_UNDECLARED');
      const printed = halves(finding);
      expect([printed.edit, printed.property]).toEqual([line, property]);
      // Put back, it is the one the migrations hold, under the name they gave it.
      put(printed.edit, printed.property);
      expect(await drift()).toEqual([]);
    }

    // The other reader took it out on purpose.
    declare();
    const dropped = await generateAppMigration(root, { name: halves(found[0]).drop });
    expect(dropped.migration?.up).toMatch(/\bdrop (?:constraint|index)\b/);
    expect(await drift()).toEqual([]);
  });

  test('inside a tenant, the index the reference stood on comes back with it', async () => {
    scoped = true;
    const line = ".references(() => member.id, { onDelete: 'cascade' })";
    put(line, 'inviterId');
    await record();
    declare();
    const found = await drift();
    const target = found.find((one) => one.cause.includes('"members_org_id_id_tenant_key"'));
    expect(target?.cause).toContain('"invites_inviter_id_tenant_fkey" on table "invites"');
    for (const finding of found) expect(halves(finding).edit).toBe(line);
    put(halves(target).edit, halves(target).property);
    expect(await drift()).toEqual([]);
  });

  // `team.team-id` is a subtraction: a property is not always an identifier.
  test('a reference to a property that is no identifier is spelled as TypeScript reads it', async () => {
    const line = ".references(() => team['team-id'])";
    const seats = (referring: boolean): void => {
      declare();
      const key = uuid().column('team_id').primaryKey();
      const team = entity('team', { table: 'teams', columns: { 'team-id': key } } as never);
      const teamId = referring ? run(`of${line}`, { team, of: uuid() }) : uuid();
      entity('seat', { table: 'seats', columns: { id: uuid().primaryKey(), teamId } } as never);
    };
    seats(true);
    await record();
    seats(false);
    const found = await drift();
    expect(found.length).toBeGreaterThan(0);
    for (const finding of found) expect(halves(finding).edit).toBe(line);
  });

  test('beside a lost rule, no other difference hands out the command that would drop it', async () => {
    const line = "invariants: (c) => [invariant('seated', c.seats.atLeast(1))]";
    put(line);
    await record();
    declare({ note: text().nullable() }, { indexes: [{ on: ['state'] }] });
    const found = await drift();
    expect(found.map((finding) => finding.code).sort()).toEqual([
      'X_DB_SCHEMA_UNDECLARED',
      'X_DB_SCHEMA_UNMIGRATED',
      'X_DB_SCHEMA_UNMIGRATED',
    ]);
    for (const finding of found) expect(halves(finding).edit).toBe(line);
    const beside = found.find((finding) => finding.code === 'X_DB_SCHEMA_UNMIGRATED');
    expect(beside?.cause).toContain('so it would drop invites_seated_check too');
    // Which it would: the command those two printed before this.
    const { migration } = await generateAppMigration(root, { name: 'record note' });
    expect(migration?.up).toContain('drop constraint "invites_seated_check"');
  });

  test('of two lost rules, dropping one on purpose says to put the other back first', async () => {
    const both =
      "invariants: (c) => [invariant('seated', c.seats.atLeast(1)), invariant('alive', c.live.isTrue())]";
    put(both);
    await record();
    declare();
    const found = await drift();
    expect(found.map((finding) => halves(finding).edit).sort()).toEqual([
      "invariants: (c) => [invariant('alive', c.live.isTrue())]",
      "invariants: (c) => [invariant('seated', c.seats.atLeast(1))]",
    ]);
    for (const finding of found) {
      expect(finding.fix).toContain('with every other rule reported here put back first: x db gen');
    }
  });

  test('a rule under a new name is not lost: the old name is a copy, and its drop stands', async () => {
    put("invariants: (c) => [invariant('seated', c.seats.atLeast(1))]");
    await record();
    put("invariants: (c) => [invariant('has_seats', c.seats.atLeast(1))]");
    const found = await drift();
    expect(found.map((finding) => finding.fix).sort()).toEqual([
      "x db gen 'drop invites_seated_check'",
      "x db gen 'record invites_has_seats_check'",
    ]);
  });

  test('a unique rule of a soft-deleted entity comes back over its live rows', async () => {
    const line = "invariants: (c) => [invariant('one_live', c.unique(['email']))]";
    const soft = { softDelete: true };
    const deletedAt = { deletedAt: timestamp().nullable() };
    declare(deletedAt, { ...soft, ...(run(`({ ${line} })`, scope) as Parts) });
    await record();
    expect(await Bun.file(join(root, MIGRATIONS_DIR, snapshotFileName(ID))).text()).toContain(
      'deleted_at is null',
    );
    declare(deletedAt, soft);
    const [finding] = await drift();
    expect(halves(finding).edit).toBe(line);
    declare(deletedAt, { ...soft, ...(run(`({ ${halves(finding).edit} })`, scope) as Parts) });
    expect(await drift()).toEqual([]);
  });

  test('a unique index over the primary key and more holds no rule of its own: its drop stands', async () => {
    declare({}, { indexes: [{ on: ['orgId', 'id'], unique: true }] });
    await record();
    declare();
    const [finding] = await drift();
    expect(finding?.fix).toBe("x db gen 'drop invites_org_id_id_key'");
  });

  test('a plain index and a column are no rule: their drop stands', async () => {
    declare({ spare: text() }, { indexes: [{ on: ['state'] }] });
    await record();
    declare();
    expect((await drift()).map((finding) => finding.fix)).toEqual([
      "x db gen 'drop spare'",
      "x db gen 'drop invites_state_idx'",
    ]);
  });
});

/** What no line can be written for: the repository holds it, so the fix is the command that shows it. */
describe('unit · a rule this cannot spell is shown as it was declared', () => {
  const git = (...args: readonly string[]) =>
    Bun.spawnSync(
      [
        'git',
        '-c',
        'user.name=t',
        '-c',
        'user.email=t@example.test',
        '-c',
        'commit.gpgsign=false',
        ...args,
      ],
      { cwd: root, timeout: 30_000, env: { ...Bun.env, ...tree.gitEnv } },
    );

  /** One commit that declared `line`, and a later one that has `after` in its place. */
  const history = async (line: string, after: string): Promise<void> => {
    const file = join(root, 'apps/web/app/invite/entity.ts');
    const source = (column: string) =>
      `export const columns = {\n${column}  live: boolean(),\n};\n`;
    git('init', '-q');
    await Bun.write(file, source(line));
    git('add', '.');
    git('commit', '-qm', 'declare');
    await Bun.write(file, source(after));
    git('commit', '-qam', 'lose it');
  };
  const printedBy = (finding: Finding | undefined): string => {
    const shown = Bun.spawnSync(['sh', '-c', halves(finding).edit], {
      cwd: root,
      timeout: 30_000,
      env: { ...Bun.env, ...tree.gitEnv },
    });
    expect(shown.exitCode).toBe(0);
    return shown.stdout.toString();
  };

  test('a check only its column type writes', async () => {
    declare({ link: url() });
    await record();
    await history('  link: url(),\n', '  link: text(),\n');
    declare();
    const [finding] = await drift();
    expect(finding?.cause).toContain("link ~ '^https?://'");
    expect(halves(finding).drop).toBe('drop invites_link_check');
    expect(printedBy(finding)).toContain('-  link: url(),');
  });

  test('a reference whose column is gone as well', async () => {
    declare();
    const target = scope['member'] as { readonly id: never };
    declare({ sentById: uuid().references(() => target.id) });
    await record();
    await history('  sentById: uuid().references(() => member.id),\n', '');
    declare();
    const found = await drift();
    expect(found.length).toBeGreaterThan(1);
    for (const finding of found) {
      expect(printedBy(finding)).toContain('-  sentById: uuid().references(() => member.id),');
    }
  });
});
