// The palette's island half under a real Solid runtime: the `open` ATTRIBUTE is written and removed
// as the caller's flag moves, the filter takes focus on open, both refs reach the caller, typing
// reaches `onQueryInput`; and the two list shapes a server render can take — loading, grouped.

import '../theme/ambient';
import { afterEach, beforeAll, describe, expect, test } from 'bun:test';
import {
  attachRef,
  byTag,
  fire,
  nodesOf,
  one,
  type RenderNode,
  renderNodes,
  withAttr,
} from '@ultimat3/core/render-nodes';
import { browserSolid, runtimeOf, type Solid } from '../browser-fake-fixture';
import { UI_KEYS } from '../i18n-keys';
import { clearSolidRuntime, setSolidRuntime } from '../theme/runtime-slot';
import { CommandPalette } from './CommandPalette';

const labels = {
  title: 'Command palette',
  filterLabel: 'Search commands',
  filterPlaceholder: 'Type a command…',
  emptyText: 'No matches',
  escHint: 'Esc',
};
const noop = (): void => {};
const base = {
  labels,
  query: '',
  items: [{ id: 'new', label: 'New link', hint: 'N' }],
  onQueryInput: noop,
  onFilterKeyDown: noop,
  onHoverItem: noop,
  onRunItem: noop,
  onClose: noop,
};

/** What a region says as it is asked. */
const said = (region: RenderNode): unknown => {
  const words = region.props['children'];
  return typeof words === 'function' ? words() : words;
};

describe('CommandPalette under a real Solid runtime', () => {
  let solid: Solid;
  beforeAll(async () => {
    solid = await browserSolid();
  });
  afterEach(clearSolidRuntime);

  // One region replaced by another that came with its words is what a screen reader misses.
  test('results, then loading, then nothing found: one region, drawn once, says each in turn', () => {
    setSolidRuntime(runtimeOf(solid));
    const [items, setItems] = solid.createSignal<typeof base.items>(base.items);
    const [loading, setLoading] = solid.createSignal(false);
    let dispose = noop;
    const output = solid.createRoot((done) => {
      dispose = done;
      return CommandPalette({
        ...base,
        open: true,
        get items() {
          return items();
        },
        get loading() {
          return loading();
        },
      });
    });
    const region = () => one(withAttr(nodesOf(output), 'role', 'status'), 'the region');
    const first = region();
    const heard = [said(first)];
    const then = (change: () => void): void => {
      change();
      solid.flush();
      expect(region()).toBe(first);
      heard.push(said(region()));
    };
    then(() => setLoading(true));
    then(() => {
      setLoading(false);
      setItems([]);
    });
    then(() => setItems(base.items));
    // No provider here, so no catalog: the key stands for the words.
    expect(heard).toEqual(['', `⟦${UI_KEYS.loading}⟧`, 'No matches', '']);
    dispose();
  });

  test('the open attribute follows the flag, focus goes to the filter, refs reach the caller', () => {
    setSolidRuntime(runtimeOf(solid));
    const [open, setOpen] = solid.createSignal(false);
    const attrs: string[] = [];
    const dialog = {
      setAttribute: (name: string) => attrs.push(`+${name}`),
      removeAttribute: (name: string) => attrs.push(`-${name}`),
    };
    let focused = 0;
    const filter = { focus: () => (focused += 1) };
    const refs: unknown[] = [];
    let dispose = noop;
    solid.createRoot((done) => {
      dispose = done;
      const output = CommandPalette({
        ...base,
        get open() {
          return open();
        },
        dialogRef: (el: unknown) => refs.push(['dialog', el]),
        filterRef: (el: unknown) => refs.push(['filter', el]),
      } as never);
      const nodes = nodesOf(output);
      attachRef(one(byTag(nodes, 'dialog'), '<dialog>'), dialog);
      attachRef(one(byTag(nodes, 'input'), '<input>'), filter);
    });
    solid.flush();
    expect(refs).toEqual([
      ['dialog', dialog],
      ['filter', filter],
    ]);
    expect(attrs).toEqual(['-open']);
    setOpen(true);
    solid.flush();
    expect(attrs).toEqual(['-open', '+open']);
    expect(focused).toBe(1);
    setOpen(false);
    solid.flush();
    expect(attrs).toEqual(['-open', '+open', '-open']);
    expect(focused).toBe(1);
    dispose();
  });

  // Focus never leaves the field, so nothing else brings the row into a list longer than its box.
  test('an arrow scrolls the row it reached into sight; a pointer scrolls nothing', () => {
    setSolidRuntime(runtimeOf(solid));
    const listOf = (...ids: string[]) => ids.map((id) => ({ id, label: id, hint: '' }));
    const [items, setItems] = solid.createSignal(listOf('a', 'b', 'c'));
    const [active, setActive] = solid.createSignal('a');
    const scrolled: string[] = [];
    let dispose = noop;
    let nodes: ReturnType<typeof nodesOf> = [];
    solid.createRoot((done) => {
      dispose = done;
      nodes = nodesOf(
        CommandPalette({
          ...base,
          open: true,
          get items() {
            return items();
          },
          get activeId() {
            return active();
          },
          onFilterKeyDown: () => setActive('c'),
          onHoverItem: (id: string) => setActive(id),
        } as never),
      );
      attachRef(one(byTag(nodes, 'dialog'), '<dialog>'), {
        setAttribute: noop,
        querySelector: (selector: string) => ({ scrollIntoView: () => scrolled.push(selector) }),
      });
    });
    solid.flush();
    const rows = withAttr(nodes, 'role', 'option');
    scrolled.length = 0;
    fire(rows[1] as (typeof rows)[number], 'onMouseMove', {});
    solid.flush();
    expect([active(), scrolled]).toEqual(['b', []]);
    fire(one(byTag(nodes, 'input'), '<input>'), 'onKeyDown', { key: 'ArrowDown' });
    solid.flush();
    const third = `[id="${rows[2]?.props['id']}"]`;
    expect([active(), scrolled]).toEqual(['c', [third]]);
    // Other results, and the row Enter runs is the third again: drawn anew, it may be out of sight.
    setItems(listOf('x', 'y', 'c'));
    solid.flush();
    expect(scrolled).toEqual([third, third]);
    // The pointer picked the row since: a list that changes under it scrolls nothing away.
    fire(rows[1] as (typeof rows)[number], 'onMouseMove', {});
    setItems(listOf('b', 'y'));
    solid.flush();
    expect(scrolled).toHaveLength(2);
    dispose();
  });

  test('an open palette whose filter cannot focus still writes the attribute', () => {
    setSolidRuntime(runtimeOf(solid));
    const attrs: string[] = [];
    let dispose = noop;
    solid.createRoot((done) => {
      dispose = done;
      const nodes = nodesOf(CommandPalette({ ...base, open: true } as never));
      attachRef(one(byTag(nodes, 'dialog'), '<dialog>'), {
        setAttribute: (name: string) => attrs.push(`+${name}`),
        removeAttribute: noop,
      });
      attachRef(one(byTag(nodes, 'input'), '<input>'), {});
    });
    solid.flush();
    expect(attrs).toEqual(['+open']);
    dispose();
  });
});

describe('CommandPalette markup', () => {
  test('typing hands the field value to onQueryInput', () => {
    const typed: string[] = [];
    const nodes = renderNodes(CommandPalette, {
      ...base,
      open: true,
      onQueryInput: (value: string) => typed.push(value),
    });
    fire(one(byTag(nodes, 'input'), '<input>'), 'onInput', { currentTarget: { value: 'ne' } });
    expect(typed).toEqual(['ne']);
  });

  test('loading says so in a status in place of the list', () => {
    const nodes = renderNodes(CommandPalette, { ...base, open: true, loading: true });
    expect(byTag(nodes, 'ul')).toHaveLength(0);
    expect(said(one(withAttr(nodes, 'role', 'status'), 'the region'))).toBe('Loading…');
  });

  // A region put on the page with its words already in it is one most screen readers do not read, so
  // it is there, empty, beside the list too. "No matches" was in none.
  test.each([
    ['a list', {}, 1, ''],
    ['nothing found', { items: [] }, 0, 'No matches'],
    ['loading, with nothing yet', { items: [], loading: true }, 0, 'Loading…'],
  ])('%s: one status region says what is in place of the list', (_state, props, lists, words) => {
    const nodes = renderNodes(CommandPalette, { ...base, open: true, ...props });
    expect(byTag(nodes, 'ul')).toHaveLength(lists);
    expect(said(one(withAttr(nodes, 'role', 'status'), 'the region'))).toBe(words);
  });

  test('grouped items render under one labelled group per run; the ungrouped run is a bare list', () => {
    const nodes = renderNodes(CommandPalette, {
      ...base,
      open: true,
      items: [
        { id: 'home', label: 'Home', hint: '' },
        { id: 'runs', label: 'Runs', hint: '', group: 'Pages' },
        { id: 'logs', label: 'Logs', hint: '', group: 'Pages' },
        { id: 'new', label: 'New', hint: '', group: 'Actions' },
      ],
    });
    const groups = withAttr(nodes, 'role', 'group');
    expect(groups).toHaveLength(2);
    const labelsById = new Map(
      byTag(nodes, 'p').map((p) => [p.props['id'], p.props['children']] as const),
    );
    expect(groups.map((g) => labelsById.get(g.props['aria-labelledby']))).toEqual([
      'Pages',
      'Actions',
    ]);
    expect(byTag(nodes, 'ul')).toHaveLength(3);
    expect(byTag(nodes, 'button')).toHaveLength(4);
  });
});
