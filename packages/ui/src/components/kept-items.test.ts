// What a live update leaves on the page of a Menu, Tabs, a Tree and an Accordion: under a real Solid
// an item whose data came again keeps its node, so the reader keeps the focus and the section they
// opened. Rebuilt, focus fell to `<body>` and the open section shut. And an inline list of panels is
// read once per change, never once per tab: each read builds every panel again.

import '../theme/ambient';
import { afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { nodesOf, type RenderNode, withAttr } from '@ultimat3/core/render-nodes';
import { browserSolid, runtimeOf, type Solid } from '../browser-fake-fixture';
import { clearSolidRuntime, setSolidRuntime } from '../theme/runtime-slot';
import { Accordion } from './Accordion';
import { DataTable } from './DataTable';
import { Menu } from './Menu';
import { Tabs } from './Tabs';
import { Tree } from './Tree';

let solid: Solid;
let dispose: () => void = () => undefined;
beforeAll(async () => {
  solid = await browserSolid();
});
afterEach(() => {
  dispose();
  clearSolidRuntime();
});

interface Item {
  readonly id: string;
  readonly label: string;
}
const FIRST: readonly Item[] = [
  { id: 'a', label: 'Alpha' },
  { id: 'b', label: 'Beta' },
  { id: 'c', label: 'Gamma' },
];
/** The same three read again, one renamed, in another order, and one gone. */
const AGAIN: readonly Item[] = [
  { id: 'c', label: 'Gamma' },
  { id: 'b', label: 'Beta two' },
];

/** `build` over a list that can be read again: the nodes of `find` before and after it was. */
function refetched(
  build: (items: () => readonly Item[]) => unknown,
  find: (nodes: readonly RenderNode[]) => readonly RenderNode[],
): { before: readonly RenderNode[]; after: readonly RenderNode[] } {
  setSolidRuntime(runtimeOf(solid));
  const [items, setItems] = solid.createSignal<readonly Item[]>(FIRST);
  const output = solid.createRoot((done) => {
    dispose = done;
    return build(items);
  });
  const walk = () => find(nodesOf(output, { components: 'keep' }));
  const before = walk();
  setItems(AGAIN);
  solid.flush();
  return { before, after: walk() };
}

const role = (name: string) => (nodes: readonly RenderNode[]) => withAttr(nodes, 'role', name);
const noop = (): void => undefined;
const trigger = (): never => 'Open' as never;

describe('unit · an item that is still listed keeps its node', () => {
  const cases: readonly (readonly [
    string,
    (items: () => readonly Item[]) => unknown,
    (nodes: readonly RenderNode[]) => readonly RenderNode[],
  ])[] = [
    [
      'Menu of commands',
      (items) =>
        Menu({
          get items() {
            return items().map((item) => ({ ...item, onSelect: noop }));
          },
          open: true,
          onOpenChange: noop,
          label: 'Row',
          trigger,
        }),
      role('menuitem'),
    ],
    [
      'Tabs',
      (items) =>
        Tabs({
          get items() {
            return items().map((item) => ({ ...item, panel: item.label as never }));
          },
          value: 'b',
          onChange: noop,
          label: 'Tabs',
        }),
      role('tab'),
    ],
    [
      'Tabs, their panels',
      (items) =>
        Tabs({
          get items() {
            return items().map((item) => ({ ...item, panel: item.label as never }));
          },
          value: 'b',
          onChange: noop,
          label: 'Tabs',
        }),
      role('tabpanel'),
    ],
    [
      'Accordion',
      (items) =>
        Accordion({
          get items() {
            return items().map(({ id, label }) => ({ id, title: label, panel: label as never }));
          },
        }),
      (nodes) => nodes.filter((node) => node.type === 'details'),
    ],
  ];

  test.each(cases)('%s', (_name, build, find) => {
    const { before, after } = refetched(build, find);
    expect(before).toHaveLength(3);
    expect(after).toHaveLength(2);
    // Gamma, then Beta: moved, renamed, and the very nodes a reader may be on.
    expect(after[0]).toBe(before[2]);
    expect(after[1]).toBe(before[1]);
  });

  test('Menu of links: the entry stays, and what it draws is drawn again only as another kind', () => {
    const { before, after } = refetched(
      (items) =>
        Menu({
          get items() {
            return items().map((item) => ({ ...item, href: `/${item.id}` }));
          },
          label: 'Links',
          trigger,
        }),
      (nodes) => nodes.filter((node) => node.type === 'a'),
    );
    expect(before).toHaveLength(3);
    expect([after[0] === before[2], after[1] === before[1]]).toEqual([true, true]);
  });

  test('Tree, in both of its renderings', () => {
    const select = refetched(
      (items) =>
        Tree({
          get nodes() {
            return items().map((item) => ({ ...item }));
          },
          onSelect: noop,
          label: 'Files',
        }),
      (nodes) => nodes.filter((node) => typeof node.type === 'function'),
    );
    const links = refetched(
      (items) =>
        Tree({
          get nodes() {
            return items().map((item) => ({ ...item }));
          },
          hrefFor: (node) => `/${node.id}`,
          label: 'Files',
        }),
      (nodes) => nodes.filter((node) => typeof node.type === 'function'),
    );
    for (const { before, after } of [select, links]) {
      expect(before).toHaveLength(3);
      expect([after[0] === before[2], after[1] === before[1]]).toEqual([true, true]);
    }
  });
});

describe('unit · an inline list is read once', () => {
  test('every panel of Tabs and Accordion is built once, whatever tab is chosen', () => {
    setSolidRuntime(runtimeOf(solid));
    let built = 0;
    const [value, setValue] = solid.createSignal('a');
    const inline = () =>
      FIRST.map(({ id, label }) => {
        built += 1;
        return { id, label, title: label, panel: label as never };
      });
    const output = solid.createRoot((done) => {
      dispose = done;
      return [
        Tabs({
          get items() {
            return inline();
          },
          get value() {
            return value();
          },
          onChange: noop,
          label: 'Tabs',
        }),
        Accordion({
          get items() {
            return inline();
          },
        }),
      ];
    });
    nodesOf(output);
    expect(built).toBe(6);
    setValue('b');
    solid.flush();
    nodesOf(output);
    expect(built).toBe(6);
  });

  test('the columns of a DataTable are built once, not twice a row', () => {
    setSolidRuntime(runtimeOf(solid));
    let built = 0;
    const output = solid.createRoot((done) => {
      dispose = done;
      return DataTable<Item>({
        get columns() {
          built += 1;
          return [{ key: 'label', header: 'Label', cell: (row: Item) => row.label }];
        },
        rows: FIRST,
        rowKey: (row) => row.id,
        caption: 'Items',
        onCursor: noop,
      });
    });
    expect(withAttr(nodesOf(output), 'data-row')).toHaveLength(3);
    expect(built).toBe(1);
  });
});
