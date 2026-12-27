// What a `packages` shard says it ran, and what `--merge` answers for a unit nobody ran: red, named.
// Without it a shard that measured nothing was as green as one that measured everything.

import { afterAll, describe, expect, test } from 'bun:test';
import { join } from 'node:path'; // why: Bun exposes no path-join primitive.
import { tempTrees } from '@ultimat3/testing';
import { readParts } from './coverage-parts';
import { writeReceipt } from './coverage-receipt-write';
import { readReceipts, unreportedFindings } from './coverage-receipts';

const trees = tempTrees();
afterAll(() => trees.dispose());

const UNITS = ['cli#1/2', 'cli#2/2', 'core', 'db', 'money'];

describe('unit · coverage receipts', () => {
  test('what every shard ran is one list, over artifact directories and attempts', async () => {
    const dir = trees.make('receipts-');
    await writeReceipt(join(dir, 'coverage-part-0-attempt-1'), '1/2', ['cli#1/2', 'core']);
    await writeReceipt(join(dir, 'coverage-part-1-attempt-1'), '2/2', ['cli#2/2', 'db']);
    await writeReceipt(join(dir, 'coverage-part-1-attempt-2'), '2/2', ['cli#2/2', 'db', 'money']);
    const read = await readReceipts(dir);
    expect([...read.ran].sort()).toEqual(UNITS);
    expect(unreportedFindings(UNITS, read)).toEqual([]);
    // A receipt beside the parts is no part.
    expect(await readParts(dir)).toEqual([]);
  });

  // The run keeps what each attempt uploaded, and the old receipt named a unit the new one left out.
  test('of a shard that ran again, the newest attempt alone says what it ran', async () => {
    const dir = trees.make('receipts-');
    await writeReceipt(join(dir, 'coverage-part-0-attempt-1'), '1/2', ['cli#1/2', 'cli#2/2']);
    await writeReceipt(join(dir, 'coverage-part-1-attempt-9'), '2/2', ['core', 'db', 'money']);
    await writeReceipt(join(dir, 'coverage-part-1-attempt-10'), '2/2', ['db', 'money']);
    const read = await readReceipts(dir);
    expect([...read.ran].sort()).toEqual(['cli#1/2', 'cli#2/2', 'db', 'money']);
    expect(unreportedFindings(UNITS, read)[0]?.cause).toContain('receipt: core.');
  });

  // It stopped between the two: what it had run by then is on no receipt, and the old one is not its.
  test('a retry that left parts and no receipt has none, whatever the attempt before it said', async () => {
    const dir = trees.make('receipts-');
    await writeReceipt(join(dir, 'coverage-part-0-attempt-1'), '1/2', ['cli#1/2', 'cli#2/2']);
    await writeReceipt(join(dir, 'coverage-part-1-attempt-1'), '2/2', ['core', 'db', 'money']);
    await Bun.write(join(dir, 'coverage-part-1-attempt-2/cli.2-of-2.json'), '{}');
    const read = await readReceipts(dir);
    expect([...read.ran].sort()).toEqual(['cli#1/2', 'cli#2/2']);
    expect(read.gaps).toEqual(['none of shard 2/2']);
  });

  test('a diff of prose is one that every shard says is', async () => {
    const dir = trees.make('receipts-');
    const say = (at: number, attempt = 1, ran: readonly string[] = []) =>
      writeReceipt(
        join(dir, `coverage-part-${String(at - 1)}-attempt-${String(attempt)}`),
        `${String(at)}/3`,
        ran,
        ran.length === 0 ? 'prose' : undefined,
      );
    await say(1);
    await say(2);
    // The third left none: it may have run anything.
    expect(await readReceipts(dir)).toMatchObject({ skipped: ['1/3', '2/3'], prose: false });
    await say(3, 1, ['core']);
    expect(await readReceipts(dir)).toMatchObject({ skipped: ['1/3', '2/3'], prose: false });
    await say(3, 2);
    const all = await readReceipts(dir);
    expect(all).toMatchObject({ skipped: ['1/3', '2/3', '3/3'], prose: true, gaps: [] });
    expect(all.ran.size).toBe(0);
  });

  // `1/2` and `1/1` were two receipts of two shards, and green over a shard that left none.
  test.each([
    ['one is missing', ['1/3', '3/3'], ['none of shard 2/3']],
    ['three in a row are missing', ['1/5', '5/5'], ['none of shard 2/5 to 4/5']],
    ['the last are missing', ['1/3'], ['none of shard 2/3 to 3/3']],
    ['two totals', ['1/2', '1/1'], ['of splits into 1 and into 2']],
    ['two of one shard', ['1/2', '1/2', '2/2'], ['2 of shard 1/2']],
    ['one that the split has not', ['1/1', '2/1'], ['of shard 2/1, which is none']],
    ['none at all', [], ['none of any shard']],
  ])('there is exactly one receipt of each shard of one split: %s', async (_what, left, gaps) => {
    const dir = trees.make('receipts-');
    for (const [at, shard] of left.entries())
      await writeReceipt(join(dir, `coverage-part-${String(at)}-attempt-1`), shard, [], 'prose');
    const read = await readReceipts(dir);
    expect(read).toMatchObject({ gaps, prose: false });
    // Said also where every unit is on one: what is there does not add up to a run.
    const [finding] = unreportedFindings([], read);
    expect(finding?.code).toBe('X_COVERAGE_UNMEASURED');
    expect(finding?.cause).toContain(gaps[0] ?? '');
  });

  // Every job of it is green but the merge, so the failed ones alone fold the same receipts again.
  test('a shard that says prose beside one that ran excuses no unit: every job runs again', async () => {
    const dir = trees.make('receipts-');
    await writeReceipt(dir, '1/2', ['cli#1/2', 'core']);
    await writeReceipt(dir, '2/2', [], 'prose');
    const read = await readReceipts(dir);
    const [finding] = unreportedFindings(UNITS, read, '4711');
    expect(finding?.cause).toContain('db, money');
    expect(finding?.cause).toContain('1 of 2 shards say the diff is prose');
    expect(finding?.fix).toMatch(/^gh run rerun 4711 {3}# all jobs/);
    // Outside of one there is no run to name, and nothing to fill in.
    const [here] = unreportedFindings(UNITS, read, null);
    expect(here?.fix).toStartWith('gh run list ');
    expect(here?.fix).not.toMatch(/<[a-z]/);
  });

  // The total is read off a file's name: one entry for each shard it claims was a billion of them.
  test('a split that no run has is told without counting it out', async () => {
    const dir = trees.make('receipts-');
    await Bun.write(
      join(dir, 'coverage-part-0-attempt-1/shard-1-of-4294967296.json'),
      '{"ran":[]}',
    );
    const read = await readReceipts(dir);
    expect(read.gaps).toEqual(['none of shard 2/4294967296 to 4294967296/4294967296']);
    expect(unreportedFindings([], read)[0]?.code).toBe('X_COVERAGE_UNMEASURED');
  });

  test('a receipt that says prose and names what it measured is none', async () => {
    const dir = trees.make('receipts-');
    const path = join(dir, 'coverage-part-0-attempt-1/shard-1-of-1.json');
    await Bun.write(path, '{"ran":["core"],"skipped":"prose"}');
    expect(await readReceipts(dir)).toMatchObject({ prose: false, gaps: ['none of any shard'] });
  });

  // The one unit named could be measured here, and the merge would find the same receipts again.
  test('where a shard left no receipt, all jobs run again', async () => {
    const dir = trees.make('receipts-');
    await writeReceipt(dir, '1/2', ['cli#1/2', 'cli#2/2', 'core']);
    const [finding] = unreportedFindings(UNITS, await readReceipts(dir), '4711');
    expect(finding?.cause).toContain('none of shard 2/2');
    // Without `--failed`, which would run only the merge again.
    expect(finding?.fix.split('#')[0]?.trim()).toBe('gh run rerun 4711');
  });

  test('a unit on no receipt is unmeasured, and named with the command that measures it', async () => {
    const dir = trees.make('receipts-');
    await writeReceipt(dir, '1/2', ['cli#1/2', 'cli#2/2', 'core']);
    await writeReceipt(dir, '2/2', []);
    const [finding, ...more] = unreportedFindings(UNITS, await readReceipts(dir));
    expect(more).toEqual([]);
    expect(finding?.code).toBe('X_COVERAGE_UNMEASURED');
    expect(finding?.cause).toContain('2 unit(s) on no shard`s receipt: db, money');
    expect(finding?.fix).toStartWith('bun run scripts/coverage-gate.ts --package db');
  });

  // The fold names a part that is missing (`foldParts`): said twice, one gap reads as two.
  test('a part of a cut unit is the fold`s to name', () => {
    const ran = new Set(['core', 'db', 'money']);
    const read = { ran, skipped: [], shards: 2, gaps: [], prose: false };
    expect(unreportedFindings(UNITS, read)).toEqual([]);
  });

  test('no receipt at all is every whole unit, never none', async () => {
    const nowhere = await readReceipts(join(trees.make('receipts-'), 'nothing-here'));
    expect(nowhere).toMatchObject({ ran: new Set(), skipped: [], shards: 0, prose: false });
    expect(unreportedFindings(UNITS, nowhere)[0]?.cause).toContain('core, db, money');
  });

  test('a file that is not a receipt says nothing', async () => {
    const dir = trees.make('receipts-');
    await Bun.write(join(dir, 'shard-1-of-2.json'), '{"ran":"core"}');
    await Bun.write(join(dir, 'shard-2-of-2.json'), 'not json');
    await Bun.write(join(dir, 'cli.1-of-2.json'), '{"ran":["core"]}');
    const read = await readReceipts(dir);
    expect([...read.ran]).toEqual([]);
    expect(read.gaps).toEqual(['none of any shard']);
  });
});
