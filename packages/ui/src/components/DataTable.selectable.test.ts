// `ListSelection.selectable` on the table: a row the reader may not act on has no box, and is out
// of the tick-all box, Ctrl/Cmd+A, the Shift range and the count — in both modes. Split from
// `DataTable.selection.test.ts`, which crossed the 500-line ceiling.

import '../theme/ambient';
import { describe, expect, test } from 'bun:test';
import { byTag, fire, type RenderNode, renderNodes } from '@ultimat3/core/render-nodes';
import { FRAMEWORK_CATALOG } from '@ultimat3/i18n';
import { browserSolid, runtimeOf } from '../browser-fake-fixture';
import { UI_KEYS } from '../i18n-keys';
import { clearSolidRuntime, setSolidRuntime } from '../theme/runtime-slot';
import { DataTable } from './DataTable';
import { NO_SELECTION, type RowSelection } from './row-selection';
import { selectionControls } from './selection-control';

interface Row {
  readonly id: string;
  readonly name: string;
}

const ROWS: readonly Row[] = [
  { id: 'r1', name: 'alpha' },
  { id: 'r2', name: 'beta' },
  { id: 'r3', name: 'gamma' },
];

const table = (selection: Record<string, unknown>): RenderNode[] =>
  renderNodes(DataTable, {
    caption: 'Invoices',
    columns: [{ key: 'name', header: 'Name', cell: (row: Row): string => row.name }],
    rows: ROWS,
    rowKey: (row: Row): string => row.id,
    selection: {
      name: 'ids',
      form: 'bulk',
      label: (row: Row): string => `Select ${row.name}`,
      value: NO_SELECTION,
      ...selection,
    },
  });

const boxes = (nodes: readonly RenderNode[]): RenderNode[] =>
  byTag(nodes, 'input').filter((node) => node.props['name'] === 'ids');
const boxFor = (nodes: readonly RenderNode[], key: string): RenderNode => {
  const found = boxes(nodes).find((node) => node.props['value'] === key);
  if (found === undefined) return expect.unreachable(`no box for ${key}`);
  return found;
};
const text = (key: string, count: number): string =>
  (FRAMEWORK_CATALOG[key] ?? key).replace('{count}', String(count));
const statusText = (nodes: readonly RenderNode[]): unknown =>
  byTag(nodes, 'p').find((node) => node.props['role'] === 'status')?.props['children'];
/** The one box that posts nothing: the tick-all box, a control of the page, not of the form. */
const pageBoxOf = (nodes: readonly RenderNode[]): RenderNode => {
  const page = byTag(nodes, 'input').find((node) => node.props['name'] === undefined);
  if (page === undefined) return expect.unreachable('no tick-all box');
  return page;
};
const key = (k: string) => ({
  key: k,
  shiftKey: false,
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  preventDefault: () => {},
});

describe('DataTable selection: a row the reader may not act on', () => {
  const seen: RowSelection[] = [];
  const locked = { selectable: (row: Row): boolean => row.id !== 'r2' };
  const live = (value: RowSelection): RenderNode[] => {
    seen.length = 0;
    return table({ ...locked, value, onChange: (next: RowSelection) => seen.push(next) });
  };

  test('a refused row draws no box, scripting off, and the others still post', () => {
    const nodes = table(locked);
    expect(boxes(nodes).map((node) => node.props['value'])).toEqual(['r1', 'r3']);
    expect(byTag(nodes, 'tr').filter((node) => node.props['data-row'] !== undefined)).toHaveLength(
      3,
    );
  });

  test('a refused row draws no box in callback mode either', () => {
    expect(boxes(live(NO_SELECTION)).map((node) => node.props['value'])).toEqual(['r1', 'r3']);
  });

  test('the tick-all box and Ctrl+A tick only the rows that may be selected', () => {
    const nodes = live(NO_SELECTION);
    fire(pageBoxOf(nodes), 'onClick', { currentTarget: {} });
    fire(boxFor(nodes, 'r1'), 'onKeyDown', { ...key('a'), ctrlKey: true });
    // Each gesture emits its own answer: the second is not the first one read again.
    expect(seen).toEqual([
      { kind: 'keys', keys: ['r1', 'r3'] },
      { kind: 'keys', keys: ['r1', 'r3'] },
    ]);
  });

  test('a Shift range steps over the refused row', () => {
    const nodes = live(NO_SELECTION);
    fire(boxFor(nodes, 'r1'), 'onClick', { shiftKey: false, currentTarget: {} });
    fire(boxFor(nodes, 'r3'), 'onClick', { shiftKey: true, currentTarget: {} });
    expect(seen.at(-1)).toEqual({ kind: 'keys', keys: ['r1', 'r3'] });
  });

  test('the count excludes a refused row', () => {
    expect(statusText(live({ kind: 'keys', keys: ['r1', 'r2'] }))).toBe(
      text(UI_KEYS.selectionCount, 1),
    );
  });

  test('a key already selected when its row becomes refused is dropped through onChange', async () => {
    const solid = await browserSolid();
    setSolidRuntime(runtimeOf(solid));
    const [refused, setRefused] = solid.createSignal<readonly string[]>([]);
    const [value, setValue] = solid.createSignal<RowSelection>({
      kind: 'keys',
      keys: ['r1', 'r2'],
    });
    const dropped: RowSelection[] = [];
    const dispose = solid.createRoot((done) => {
      DataTable({
        caption: 'Invoices',
        columns: [{ key: 'name', header: 'Name', cell: (row: Row): string => row.name }],
        rows: ROWS,
        rowKey: (row: Row): string => row.id,
        selection: {
          name: 'ids',
          label: (row: Row): string => row.name,
          selectable: (row: Row): boolean => !refused().includes(row.id),
          get value() {
            return value();
          },
          onChange: (next: RowSelection) => {
            dropped.push(next);
            setValue(next);
          },
        },
      });
      return done;
    });
    solid.flush();
    expect(dropped).toEqual([]);
    setRefused(['r2']);
    solid.flush();
    expect(dropped).toEqual([{ kind: 'keys', keys: ['r1'] }]);
    dispose();
    clearSolidRuntime();
  });

  test('a mounted table whose predicate is replaced loses the box, with no onChange to prune it', async () => {
    const solid = await browserSolid();
    setSolidRuntime(runtimeOf(solid));
    // Boxed: a Solid 2 signal never holds a function — it would read one as a compute or updater.
    const [canSelect, setCanSelect] = solid.createSignal<{ readonly test: (row: Row) => boolean }>({
      test: () => true,
    });
    const row = ROWS[1] as Row;
    let cell: () => RenderNode | null = () => null;
    const dispose = solid.createRoot((done) => {
      const controls = selectionControls<Row>(
        () => ({
          name: 'ids',
          label: (item: Row): string => item.name,
          value: NO_SELECTION,
          get selectable() {
            return canSelect().test;
          },
        }),
        () => ROWS.map((item) => ({ key: item.id, item })),
        () => true,
      );
      // What the cell holds: a thunk, read again whenever its memo says the answer changed.
      cell = controls.box(() => row, row.id) as unknown as () => RenderNode | null;
      return done;
    });
    expect(cell()?.props['value']).toBe('r2');
    setCanSelect({ test: (item: Row) => item.id !== 'r2' });
    solid.flush();
    // The old box would still post r2 in the form: it is gone, not merely unticked.
    expect(cell()).toBeNull();
    setCanSelect({ test: () => true });
    solid.flush();
    expect(cell()?.props['value']).toBe('r2');
    dispose();
    clearSolidRuntime();
  });

  test('a table whose every row is refused has a disabled tick-all box', () => {
    const nodes = table({ selectable: () => false, onChange: () => {} });
    expect(boxes(nodes)).toHaveLength(0);
    expect(pageBoxOf(nodes).props['disabled']).toBe(true);
  });

  test('absent, every row is selectable', () => {
    expect(boxes(table({}))).toHaveLength(3);
  });
});
