// The rows of a selectable `DataTable` in a REAL island whose `selection.onChange` comes and goes:
// a page that takes selections only while nothing is under way. Mounted without one, a row's box
// was a form's for good, and a click on it told nobody. A tick must still leave the box it was made
// on in place: the caller's `selection` object is a new one with each. And the tick-all box comes
// back with a table that was gone: built after the mount, it stopped every update of the island.

import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test';
import type { MountedIsland } from '@ultimat3/testing';
import { mountIsland } from '@ultimat3/testing';
import { buildIslands } from './island-bundle';
import type { FixtureApp } from './templates/island-fixture';
import { fixtureAppRoot } from './templates/island-fixture';

const FILE = 'apps/web/site/selection-mode.island.tsx';
const RUNTIME =
  'createContext, createEffect, createMemo, createRoot, createSignal, getOwner, onCleanup, runWithOwner, untrack, useContext';

const ISLAND = `import { ${RUNTIME} } from 'solid-js';
import { render } from '@solidjs/web';
import * as UI from '@ultimat3/ui';

const ROWS = [{ id: '1', name: 'One' }, { id: '2', name: 'Two' }];
export function mount(el: HTMLElement): () => void {
  UI.setSolidRuntime({ ${RUNTIME} });
  const [value, setValue] = createSignal(UI.NO_SELECTION);
  const [taking, setTaking] = createSignal(false);
  const [broken, setBroken] = createSignal(undefined);
  const [matching, setMatching] = createSignal({ name: 'all', filter: 'q', count: 9 });
  const heard: string[] = [];
  Object.assign(globalThis, { __selection: { setTaking, setMatching, setBroken, clear: () => setValue(UI.NO_SELECTION), heard } });
  const onChange = (next) => {
    heard.push(next.kind === 'keys' ? next.keys.join() : next.kind);
    setValue(next);
  };
  return render(() => (
    <UI.DataTable caption="Rows" emptyTitle="None" rows={ROWS} rowKey={(row) => row.id} error={broken()}
      columns={[{ key: 'name', header: 'Name', cell: (row) => row.name }]}
      selection={{
        name: 'ids', value: value(), label: (row) => 'Select ' + row.name,
        matching: matching(),
        onChange: taking() ? onChange : undefined,
      }} />
  ), el);
}
`;

interface Handle {
  setTaking(on: boolean): void;
  setBroken(error: unknown): void;
  setMatching(matching: { name: string; filter: string; count: number }): void;
  clear(): void;
  readonly heard: readonly string[];
}

let app: FixtureApp | undefined;
let built: Awaited<ReturnType<typeof buildIslands>> | undefined;
let mounted: MountedIsland | undefined;
beforeAll(async () => {
  app = await fixtureAppRoot('ui-selection-mode', [{ path: FILE, contents: ISLAND }]);
  built = await buildIslands(app.path);
}, 60_000);
afterAll(() => app?.[Symbol.dispose]());
// Built once and mounted for each test: the selection, the filter and what was heard are the island's
// own state, and one mounted for the file handed each test what the last one left in them.
beforeEach(async () => {
  const [root, islands] = [app?.path, built];
  if (root === undefined || islands === undefined) return expect.unreachable('not built');
  mounted = await mountIsland({ build: async () => islands, root, file: FILE });
});
afterEach(() => {
  mounted?.[Symbol.dispose]();
  mounted = undefined;
  Reflect.deleteProperty(globalThis, '__selection');
});
const handle = (): Handle => Reflect.get(globalThis, '__selection') as Handle;

test('unit · a table’s rows call back while the selection has an `onChange`, and only then', () => {
  const island = mounted ?? expect.unreachable('not mounted');
  const { setTaking, heard } = handle();
  const box = () => island.find('input[value="1"]') ?? expect.unreachable('no box');
  /** What the list is while it takes selections: the tick-all box, a count, a way to clear. */
  const controls = () => [
    island.find('thead input') !== null,
    island.find('p[role="status"]') !== null,
    island.find('div[role="group"] button') !== null,
  ];
  const take = (on: boolean): void => {
    setTaking(on);
    island.flush();
  };
  const row = island.find('tr[data-row="1"]');

  expect([island.fire(box(), 'click'), controls()]).toEqual([false, [false, false, false]]);
  // Ticks of the form's own, which no selection holds: the filter, and a row.
  const all = () => island.find('input[name="all"]') ?? expect.unreachable('no filter box');
  all().checked = true;
  box().checked = true;

  take(true);
  expect(controls()).toEqual([true, true, true]);
  expect([all().checked, box().checked]).toEqual([false, false]);
  const ticked = box();
  expect(island.fire(ticked, 'click', { shiftKey: false })).toBe(true);
  island.flush();
  expect([heard, box() === ticked, ticked.checked]).toEqual([['1'], true, true]);
  // Escape clears, by the same handlers.
  const key = { key: 'Escape', preventDefault: () => {} };
  expect(island.fire(ticked, 'keydown', key)).toBe(true);
  island.flush();
  expect([heard, box() === ticked, ticked.checked]).toEqual([['1', ''], true, false]);
  expect(island.fire(all(), 'change', { currentTarget: { checked: true } })).toBe(true);
  island.flush();
  expect(heard.at(-1)).toBe('matching');

  take(false);
  expect([island.fire(box(), 'click'), controls()]).toEqual([false, [false, false, false]]);
  expect(island.find('tr[data-row="1"]') === row).toBe(true);
});

test('unit · a table that failed and came back has its tick-all box, and goes on updating', () => {
  const island = mounted ?? expect.unreachable('not mounted');
  const { setTaking, setBroken, clear, heard } = handle();
  clear();
  setTaking(true);
  island.flush();
  setBroken({ code: 'X_TEST', cause: 'the query failed', fix: 'retry' });
  island.flush();
  expect(island.find('thead input')).toBeNull();
  setBroken(undefined);
  island.flush();
  const all = island.find('thead input') ?? expect.unreachable('no tick-all box');
  island.fire(island.find('input[value="2"]'), 'click', { shiftKey: false });
  island.flush();
  expect([heard.at(-1), Reflect.get(all, 'indeterminate')]).toEqual(['2', true]);
});

test('unit · a tick on "all matching" is for the filter it was made on, whatever the count', () => {
  const island = mounted ?? expect.unreachable('not mounted');
  const { setTaking, setMatching, clear } = handle();
  clear();
  setTaking(false);
  island.flush();
  const all = island.find('input[name="all"]') ?? expect.unreachable('no filter box');
  all.checked = true;
  const matching = (filter: string, count: number): unknown[] => {
    setMatching({ name: 'all', filter, count });
    island.flush();
    const now = island.find('input[name="all"]');
    return [now === all, now?.checked, now?.getAttribute('value') ?? now?.value];
  };
  expect(matching('q', 12)).toEqual([true, true, 'q']);
  expect(matching('q=closed', 12)).toEqual([false, false, 'q=closed']);
});

test('unit · "all matching" taken off while nobody listened is what the caller says once they do', () => {
  const island = mounted ?? expect.unreachable('not mounted');
  const { setTaking, setMatching, clear } = handle();
  const take = (on: boolean): void => {
    setTaking(on);
    island.flush();
  };
  clear();
  setMatching({ name: 'all', filter: 'q', count: 9 });
  take(true);
  const all = () => island.find('input[name="all"]') ?? expect.unreachable('no filter box');
  island.fire(all(), 'change', { currentTarget: { checked: true } });
  island.flush();
  expect(all().checked).toBe(true);
  take(false);
  all().checked = false;
  take(true);
  expect(all().checked).toBe(true);
});

/** What a box shows and what a form reset would give back, which no list hears of. */
const both = (box: { checked: boolean; defaultChecked: boolean } | null) => [
  box?.checked,
  box?.defaultChecked,
];

test('unit · while the list calls back, a form reset gives every box what the selection says', () => {
  const island = mounted ?? expect.unreachable('not mounted');
  const { setTaking, setMatching, clear } = handle();
  clear();
  setMatching({ name: 'all', filter: 'q', count: 9 });
  setTaking(true);
  island.flush();
  const boxes = () =>
    ['input[value="1"]', 'thead input', 'input[name="all"]'].map((at) => both(island.find(at)));
  expect(boxes()).toEqual([
    [false, false],
    [false, false],
    [false, false],
  ]);
  island.fire(island.find('input[name="all"]'), 'change', { currentTarget: { checked: true } });
  island.flush();
  expect(boxes()).toEqual([
    [true, true],
    [true, true],
    [true, true],
  ]);
  clear();
  island.flush();
  expect(boxes()).toEqual([
    [false, false],
    [false, false],
    [false, false],
  ]);
});

test('unit · and "all matching" of one filter is no default under another', () => {
  const island = mounted ?? expect.unreachable('not mounted');
  const { setTaking, setMatching, clear } = handle();
  const all = () => island.find('input[name="all"]');
  clear();
  setTaking(true);
  island.flush();
  island.fire(all(), 'change', { currentTarget: { checked: true } });
  island.flush();
  // A form's own from here on, drawn with the tick.
  setTaking(false);
  island.flush();
  expect(both(all())).toEqual([true, true]);
  setMatching({ name: 'all', filter: 'q=closed', count: 9 });
  island.flush();
  expect(both(all())).toEqual([false, false]);
});
