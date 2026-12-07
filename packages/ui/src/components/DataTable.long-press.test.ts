// A finger held on a row calls `onRowLongPress` with that row, bound as a board card's is: touch
// only, never on a short tap or after travel, the lift's own click swallowed and a keyboard click
// left alone. Callback mode only; a table with no callback binds nothing.

import '../theme/ambient';
import { afterEach, describe, expect, jest, test } from 'bun:test';
import { attachRef, byTag, type RenderNode, renderNodes } from '@ultimat3/core/render-nodes';
import { syncRuntime } from '../browser-fake-fixture';
import { DRAG_THRESHOLD_PX } from '../drag/pointer-drag';
import { clearSolidRuntime, setSolidRuntime } from '../theme/runtime-slot';
import { DataTable } from './DataTable';
import { LONG_PRESS_MS } from './long-press';

interface Row {
  readonly id: string;
  readonly name: string;
}

const ROWS: readonly Row[] = [
  { id: 'r1', name: 'alpha' },
  { id: 'r2', name: 'beta' },
];

const table = (extra: Record<string, unknown>): RenderNode[] =>
  renderNodes(DataTable, {
    caption: 'Invoices',
    columns: [{ key: 'name', header: 'Name', cell: (row: Row): string => row.name }],
    rows: ROWS,
    rowKey: (row: Row): string => row.id,
    ...extra,
  });

type Listener = (event: unknown) => void;

/** The `<tr>` of `key`, its ref attached to a fake element that records its listeners. */
function rowListeners(nodes: readonly RenderNode[], key: string): Map<string, Listener> {
  const row = byTag(nodes, 'tr').find((node) => node.props['data-row'] === key);
  if (row === undefined) return expect.unreachable(`no row ${key}`);
  const listeners = new Map<string, Listener>();
  attachRef(row, {
    addEventListener: (type: string, fn: Listener) => listeners.set(type, fn),
  });
  return listeners;
}

const down = (listeners: Map<string, Listener>, pointerType = 'touch'): void =>
  listeners.get('pointerdown')?.({ pointerType, clientX: 5, clientY: 5 });

const click = (listeners: Map<string, Listener>, detail: number) => {
  const seenBy = { prevented: false, stopped: false };
  listeners.get('click')?.({
    detail,
    preventDefault: () => {
      seenBy.prevented = true;
    },
    stopPropagation: () => {
      seenBy.stopped = true;
    },
  });
  return seenBy;
};

describe('DataTable onRowLongPress', () => {
  afterEach(() => {
    jest.useRealTimers();
    clearSolidRuntime();
  });

  test('a finger held on a row calls back with that row', () => {
    jest.useFakeTimers();
    const seen: Row[] = [];
    const listeners = rowListeners(table({ onRowLongPress: (row: Row) => seen.push(row) }), 'r2');
    down(listeners);
    jest.advanceTimersByTime(LONG_PRESS_MS - 1);
    expect(seen).toEqual([]);
    jest.advanceTimersByTime(1);
    expect(seen).toEqual([{ id: 'r2', name: 'beta' }]);
  });

  test('a short tap, a mouse press and a drag call nothing', () => {
    jest.useFakeTimers();
    const seen: Row[] = [];
    const listeners = rowListeners(table({ onRowLongPress: (row: Row) => seen.push(row) }), 'r1');
    down(listeners);
    listeners.get('pointerup')?.({});
    jest.advanceTimersByTime(1_000);
    down(listeners, 'mouse');
    jest.advanceTimersByTime(1_000);
    down(listeners);
    listeners.get('pointermove')?.({ clientX: 5, clientY: 5 + DRAG_THRESHOLD_PX });
    jest.advanceTimersByTime(1_000);
    expect(seen).toEqual([]);
    // A tap's click is the reader's: nothing fired, so nothing is swallowed.
    expect(click(listeners, 1)).toEqual({ prevented: false, stopped: false });
  });

  test('only the lift’s click is swallowed; a keyboard click is left alone', () => {
    jest.useFakeTimers();
    const listeners = rowListeners(table({ onRowLongPress: () => {} }), 'r1');
    down(listeners);
    jest.advanceTimersByTime(1_000);
    expect(click(listeners, 1)).toEqual({ prevented: true, stopped: true });
    expect(click(listeners, 1)).toEqual({ prevented: false, stopped: false });

    down(listeners);
    jest.advanceTimersByTime(1_000);
    expect(click(listeners, 0)).toEqual({ prevented: false, stopped: false });
  });

  test('a row disposed with a finger still down cancels its pending press', () => {
    jest.useFakeTimers();
    const sync = syncRuntime();
    setSolidRuntime(sync.runtime);
    const seen: Row[] = [];
    const listeners = rowListeners(table({ onRowLongPress: (row: Row) => seen.push(row) }), 'r1');
    down(listeners);
    sync.unmount();
    jest.advanceTimersByTime(1_000);
    expect(seen).toEqual([]);
  });

  test('without a callback no long press is bound', () => {
    const row = byTag(table({}), 'tr').find((node) => node.props['data-row'] === 'r1');
    expect(row?.props['ref']).toBeUndefined();
  });
});
