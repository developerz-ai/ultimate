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

test('three rows are three nodes, also when a key looks like the name made up for a twin', () => {
  solid.createRoot((dispose) => {
    const rows = keptRows(
      runtimeOf(solid),
      (option: Option) => option.value,
      (option, key) => ({ key, label: () => option().label }),
    );
    // Every spelling a second or a third `a` was, or might be, told apart by.
    for (const other of ['a\u00001', 'a\u00002', 'a\u00003']) {
      for (const values of [
        ['a', other, 'a'],
        ['a', 'a', other],
        [other, 'a', 'a'],
      ]) {
        const nodes = rows(values.map((value, at) => ({ value, label: String(at) })));
        solid.flush();
        expect(new Set(nodes).size).toBe(3);
        expect(nodes.map((node) => node.label())).toEqual(['0', '1', '2']);
        // And each is built with the key it was given.
        expect(nodes.map((node) => node.key)).toEqual(values);
      }
    }
    dispose();
  });
});

test('a row put in above leaves the twins their nodes; one twin less disposes one', () => {
  solid.createRoot((dispose) => {
    const gone: string[] = [];
    const rows = keptRows(
      runtimeOf(solid),
      (option: Option) => option.value,
      (option) => {
        const { label } = option();
        solid.onCleanup(() => gone.push(label));
        return { label };
      },
    );
    const [one, two] = rows([
      { value: 'a', label: 'one' },
      { value: 'a', label: 'two' },
    ]);
    const moved = rows([
      { value: 'b', label: 'new' },
      { value: 'a', label: 'one' },
      { value: 'a', label: 'two' },
    ]);
    solid.flush();
    expect([moved[1] === one, moved[2] === two, gone]).toEqual([true, true, []]);
    rows([{ value: 'a', label: 'one' }]);
    solid.flush();
    expect(gone.sort()).toEqual(['new', 'two']);
    dispose();
  });
});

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

test('refused, a second row under one key leaves every row as it was drawn', () => {
  solid.createRoot((dispose) => {
    const built: string[] = [];
    const rows = keptRows(
      runtimeOf(solid),
      (option: Option) => option.value,
      (option, key) => {
        built.push(key);
        return { label: () => option().label };
      },
      (key) => new RangeError(key),
    );
    const [drawn] = rows([{ value: 'a', label: 'one' }]);
    expect(() =>
      rows([
        { value: 'new', label: 'new' },
        { value: 'a', label: 'two' },
        { value: 'a', label: 'three' },
      ]),
    ).toThrow(new RangeError('a'));
    solid.flush();
    expect([drawn?.label(), built]).toEqual(['one', ['a']]);
    dispose();
  });
});
