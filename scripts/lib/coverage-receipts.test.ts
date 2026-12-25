// What a `packages` shard says it ran, and what `--merge` answers for a unit nobody ran: red, named.
// Without it a shard that measured nothing was as green as one that measured everything.

import { afterAll, describe, expect, test } from 'bun:test';
import { join } from 'node:path'; // why: Bun exposes no path-join primitive.
import { tempTrees } from '@ultimat3/testing';
import { readParts } from './coverage-parts';
import { readReceipts, unreportedFindings, writeReceipt } from './coverage-receipts';

const trees = tempTrees();
afterAll(() => trees.dispose());

const UNITS = ['cli#1/2', 'cli#2/2', 'core', 'db', 'money'];

describe('unit · coverage receipts', () => {
  test('what every shard ran is one list, over artifact directories and attempts', async () => {
    const dir = trees.make('receipts-');
    await writeReceipt(join(dir, 'coverage-part-0-attempt-1'), '1/2', ['cli#1/2', 'core']);
    await writeReceipt(join(dir, 'coverage-part-1-attempt-1'), '2/2', ['cli#2/2', 'db']);
    await writeReceipt(join(dir, 'coverage-part-1-attempt-2'), '2/2', ['cli#2/2', 'db', 'money']);
    const ran = await readReceipts(dir);
    expect([...ran].sort()).toEqual(UNITS);
    expect(unreportedFindings(UNITS, ran)).toEqual([]);
    // A receipt beside the parts is no part.
    expect(await readParts(dir)).toEqual([]);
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
    expect(unreportedFindings(UNITS, new Set(['core', 'db', 'money']))).toEqual([]);
  });

  test('no receipt at all is every whole unit, never none', async () => {
    const nowhere = await readReceipts(join(trees.make('receipts-'), 'nothing-here'));
    expect(nowhere.size).toBe(0);
    expect(unreportedFindings(UNITS, nowhere)[0]?.cause).toContain('core, db, money');
  });

  test('a file that is not a receipt says nothing', async () => {
    const dir = trees.make('receipts-');
    await Bun.write(join(dir, 'shard-1-of-2.json'), '{"ran":"core"}');
    await Bun.write(join(dir, 'shard-2-of-2.json'), 'not json');
    await Bun.write(join(dir, 'cli.1-of-2.json'), '{"ran":["core"]}');
    expect([...(await readReceipts(dir))]).toEqual([]);
  });
});
