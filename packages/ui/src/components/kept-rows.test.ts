// Two rows under one key, for a list whose keys are not the app's to promise: a `Radio`'s option
// values. The rest of the rule — one node per key, disposal, a build that throws — is held through
// the table's use of it, in `data-table-rows.test.ts`.

import { beforeAll, expect, test } from 'bun:test';
import { browserSolid, runtimeOf, type Solid } from '../browser-fake-fixture';
import { keptRows } from './kept-rows';

let solid: Solid;
beforeAll(async () => {
  solid = await browserSolid('development');
});

interface Option {
  readonly value: string;
  readonly label: string;
}

test('a twin has a node of its own, and each keeps its node while both are listed', () => {
  solid.createRoot((dispose) => {
    const rows = keptRows(
      runtimeOf(solid),
      (option: Option) => option.value,
      (option) => ({ label: () => option().label }),
    );
    const drawn = (...labels: string[]) => rows(labels.map((label) => ({ value: 'a', label })));
    const before = drawn('one', 'two');
    expect(before[0]).not.toBe(before[1]);
    const after = drawn('ONE', 'TWO');
    solid.flush();
    expect(after).toEqual(before);
    expect([after[0] === before[0], after[1] === before[1]]).toEqual([true, true]);
    expect(after.map((node) => node.label())).toEqual(['ONE', 'TWO']);
    dispose();
  });
});
