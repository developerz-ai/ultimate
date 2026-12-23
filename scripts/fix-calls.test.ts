// `errors` asks whether the call a `fix:` prints exists. Each case is a line this repo shipped, and
// the last block reads the real tree: the members the rule holds `db.<entity>` to are the ones a
// real handle answers.

import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { clearRegistry, database, entity, memoryDriver, uuid } from '@ultimat3/entity';
import type { ReceiverMembers } from './fix-calls';
import { callsOn, fixCallGaps, fixLines, receiverMembers } from './fix-calls';
import { ANY_TABLE, FIX_RECEIVERS, INTERPOLATED } from './lib/fix-receivers';
import { REPO_SCAN_TIMEOUT_MS, repoRoot } from './lib/run';

setDefaultTimeout(REPO_SCAN_TIMEOUT_MS);

afterAll(() => {
  clearRegistry();
});

const known = (receiver: string, under: string, ...members: string[]): ReceiverMembers => ({
  row: [receiver, under, 'packages/a/src/a.ts', 'A'],
  members: new Set(members),
  unresolved: [],
});
const line = (fix: string, owner = 'packages/entity/src/x.ts') => ({
  owner,
  at: owner,
  line: 1,
  fix,
});
const TABLE = known(ANY_TABLE, 'packages/', 'where', 'andWhere', 'one', 'all');

const refused = (fix: string, receivers: readonly ReceiverMembers[], owner?: string) =>
  fixCallGaps([line(fix, owner)], receivers).map(
    (finding) => finding.cause.match(/calls \.(\w+)/)?.[1],
  );

describe('unit · a fix line calls a method its object has', () => {
  test('the lines that shipped: findById on the handle, tx on ctx, html on the artifact writer', () => {
    expect(
      refused(`const fresh = await db.\${entityName}.findById(id)   # re-read`, [TABLE]),
    ).toEqual(['findById']);
    expect(refused('await db.notes.findById(id)', [TABLE])).toEqual(['findById']);
    expect(refused('ctx.tx(async (tx) => ...)', [known('ctx', 'packages/', 'now')])).toEqual([
      'tx',
    ]);
    expect(
      refused(
        'artifact.html()   // instead',
        [known('artifact', 'packages/scraping/', 'save')],
        'packages/scraping/src/x.ts',
      ),
    ).toEqual(['html']);
  });

  test('the repaired lines pass, chained and interpolated', () => {
    for (const fix of [
      'const fresh = await db.notes.where({ id }).one()   # re-read',
      `await db.\${entity.$name}.andWhere('id', 'in', ids).all()`,
      'db.<entity>.where({ id }).one()',
    ]) {
      expect(refused(fix, [TABLE])).toEqual([]);
    }
  });

  test('a later link of a table`s chain is judged too', () => {
    expect(refused("db.posts.where({ a: f(1) }).findById('x')", [TABLE])).toEqual(['findById']);
  });

  test('an entity`s bare name is not its handle', () => {
    const entityOnly = known(INTERPOLATED, 'packages/entity/', '$view');
    expect(refused(`\${entityName}.where({ id }).one()`, [entityOnly])).toEqual(['where']);
    expect(refused(`db.\${entityName}.where({ id }).one()`, [entityOnly])).toEqual([]);
  });

  test('a row holds only under its own package, and never for the tail of a longer name', () => {
    const page = known('page', 'packages/scraping/', 'html');
    expect(refused('page.getByRole("x")', [page], 'packages/testing/src/x.ts')).toEqual([]);
    expect(refused('page.getByRole("x")', [page], 'packages/scraping/src/x.ts')).toEqual([
      'getByRole',
    ]);
    expect(
      refused('session.page.getByRole("x"); homepage.go()', [page], 'packages/scraping/src/x.ts'),
    ).toEqual([]);
  });

  test('an interface that could not be read is a finding, never a pass', () => {
    const [finding, ...rest] = fixCallGaps(
      [line('db.notes.findById(id)')],
      [{ ...TABLE, unresolved: ['packages/a/src/a.ts#Gone'] }],
    );
    expect(rest).toEqual([]);
    expect(finding?.code).toBe('X_FIX_RECEIVER_UNREAD');
    expect(finding?.cause).toContain('packages/a/src/a.ts#Gone');
    expect(fixCallGaps([], [{ ...TABLE, members: new Set() }])).toHaveLength(1);
  });

  test.each(['db.notes.where(', 'db.notes.where({ id', 'db.notes.where(((', 'db.notes.where({}).'])(
    'an unterminated %j ends the read',
    (fix) => {
      expect(callsOn(ANY_TABLE, fix).map((call) => call.method)).toEqual(['where']);
    },
  );
});

describe('unit · the rule against this tree', () => {
  test('every receiver`s interface is read whole', async () => {
    const receivers = await receiverMembers(repoRoot());
    expect(receivers).toHaveLength(FIX_RECEIVERS.length);
    expect(fixCallGaps([], receivers)).toEqual([]);
  });

  test('`db.<entity>` is held to exactly what a handle answers at run time', async () => {
    const notes = entity('fix_calls_notes', { columns: { id: uuid().primaryKey() } });
    const handle = database({ notes }, { driver: memoryDriver() }).notes;
    const table = (await receiverMembers(repoRoot())).find((one) => one.row[0] === ANY_TABLE);
    expect([...(table?.members ?? [])].sort()).toEqual(Object.keys(handle).sort());
  });

  test('the lines it reads hold both halves: the source and the error pages', async () => {
    const lines = await fixLines(repoRoot());
    const calls = lines.filter((one) => callsOn(ANY_TABLE, one.fix).length > 0);
    expect(calls.some((one) => one.at.startsWith('packages/entity/src/'))).toBe(true);
    expect(calls.some((one) => one.at.startsWith('wiki/Error-Codes-'))).toBe(true);
  }, 60_000);
});
