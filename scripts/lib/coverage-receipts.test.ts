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

  test('a diff of prose is one that every shard says is: all of them, and none twice', async () => {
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
    expect(all).toMatchObject({ skipped: ['1/3', '2/3', '3/3'], prose: true });
    expect(all.ran.size).toBe(0);
  });

  test('a shard that says prose beside one that ran excuses no unit, and is counted', async () => {
    const dir = trees.make('receipts-');
    await writeReceipt(dir, '1/2', ['cli#1/2', 'core']);
    await writeReceipt(dir, '2/2', [], 'prose');
    const [finding] = unreportedFindings(UNITS, await readReceipts(dir));
    expect(finding?.cause).toContain('db, money');
    expect(finding?.cause).toContain('1 of 2 shards say the diff is prose');
  });

  test('a unit on no receipt is unmeasured, and named with the command that measures it', async () => {
    const dir = trees.make('receipts-');
    await writeReceipt(dir, '1/2', ['cli#1/2', 'cli#2/2', 'core']);
    const [finding, ...more] = unreportedFindings(UNITS, await readReceipts(dir));
    expect(more).toEqual([]);
    expect(finding?.code).toBe('X_COVERAGE_UNMEASURED');
    expect(finding?.cause).toContain('2 unit(s) on no shard`s receipt: db, money');
    expect(finding?.fix).toStartWith('bun run scripts/coverage-gate.ts --package db');
  });

  // The fold names a part that is missing (`foldParts`): said twice, one gap reads as two.
  test('a part of a cut unit is the fold`s to name', () => {
    const ran = new Set(['core', 'db', 'money']);
    expect(unreportedFindings(UNITS, { ran, skipped: [], shards: 2, prose: false })).toEqual([]);
  });

  test('no receipt at all is every whole unit, never none', async () => {
    const nowhere = await readReceipts(join(trees.make('receipts-'), 'nothing-here'));
    expect(nowhere).toEqual({ ran: new Set(), skipped: [], shards: 0, prose: false });
    expect(unreportedFindings(UNITS, nowhere)[0]?.cause).toContain('core, db, money');
  });

  test('a file that is not a receipt says nothing', async () => {
    const dir = trees.make('receipts-');
    await Bun.write(join(dir, 'shard-1-of-2.json'), '{"ran":"core"}');
    await Bun.write(join(dir, 'shard-2-of-2.json'), 'not json');
    await Bun.write(join(dir, 'cli.1-of-2.json'), '{"ran":["core"]}');
    expect([...(await readReceipts(dir)).ran]).toEqual([]);
  });
});
