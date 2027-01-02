// `flake-hunt-documents.ts`: what `run` and `replay` wrote is read back as it was, and a document that
// is off in any field is a finding with the command that writes it again, never a throw.

import { afterAll, describe, expect, test } from 'bun:test';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { tempTrees } from '../packages/testing/src/temp-tree';
import { readDocuments } from './flake-hunt-documents';
import type { Replay } from './flake-hunt-replay';
import type { RoundDoc } from './flake-hunt-round';

const trees = tempTrees();
afterAll(() => trees.dispose());

const round: RoundDoc = {
  suite: 'live',
  seed: 11,
  round: 2,
  ok: false,
  // A test may print any character, and its name may be empty: neither makes its round unreadable.
  failures: [{ file: 'a.test.ts', test: '', excerpt: 'got \u0000' }],
  passed: [{ file: 'a.test.ts', tests: ['b'] }],
  findings: [{ code: 'X_TEST_FAILED', cause: 'c', fix: 'f' }],
  rerun: 'R',
  tail: '',
};
const replay: Replay = {
  number: 7,
  title: 'flake: a.test.ts > b',
  mark: 'as read',
  suite: 'live',
  file: 'a.test.ts',
  test: 'b',
  orders: [{ suite: 'live', round: 1, seed: 3 }],
  recorded: [90],
  passedBefore: false,
  red: [{ seed: 90, excerpt: 'Expected: 1' }],
  unread: [],
};

async function read(...datas: readonly unknown[]) {
  const dir = await trees.make('flake-hunt-documents-');
  const paths = datas.map((_, at) => join(dir, `${at}.json`));
  for (const [at, data] of datas.entries())
    await Bun.write(paths[at] ?? '', JSON.stringify({ ok: true, data }));
  return readDocuments(paths);
}

describe('unit · flake-hunt · the documents read back', () => {
  test('a round and a replay come back as they were written', async () => {
    expect(await read(round, { replays: [replay] }, { replays: [] })).toEqual({
      rounds: [round],
      replays: [replay],
      unreadable: [],
    });
  });

  test.each([
    ['no data', undefined],
    ['null', null],
    ['a list', []],
    ['a failure that is null', { ...round, failures: [null] }],
    ['a failure with no excerpt', { ...round, failures: [{ file: 'a.test.ts', test: 'b' }] }],
    ['a pass that names no tests', { ...round, passed: [{ file: 'a.test.ts' }] }],
    ['no findings', { ...round, findings: undefined }],
    ['a seed bun cannot take', { ...round, seed: 0 }],
    ['replays that are no list', { replays: {} }],
    ['a replay that is null', { replays: [replay, null] }],
    ['a replay with no recorded seeds', { replays: [{ ...replay, recorded: undefined }] }],
    ['a red seed with no words', { replays: [{ ...replay, red: [{ seed: 90 }] }] }],
  ])('%s is a finding, and the round beside it is read', async (_, data) => {
    const { rounds, replays, unreadable } = await read(data, round);
    expect({ rounds, replays }).toEqual({ rounds: [round], replays: [] });
    expect(unreadable.map(({ code }) => code)).toEqual(['X_FLAKE_HUNT_UNREADABLE']);
  });

  test('the fix writes the same kind of document again', async () => {
    const { unreadable } = await read(null, { replays: [null] });
    expect(unreadable[0]?.fix).toStartWith(
      'bun run scripts/flake-hunt.ts run --suite unit --json > ',
    );
    expect(unreadable[1]?.fix).toStartWith(
      'bun run scripts/flake-hunt.ts replay <round.json…> --json > ',
    );
  });
});
