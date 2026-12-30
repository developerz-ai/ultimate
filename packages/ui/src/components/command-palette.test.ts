// The wiring of the palette — what the markup carries and what a click or a key hands back —
// asked of the component; the rules have their own tests in `command-palette-view.test.ts`.

import { describe, expect, test } from 'bun:test';
import {
  byTag,
  fire,
  nodesOf,
  one,
  type RenderNode,
  renderNodes,
  withAttr,
} from '@ultimat3/core/render-nodes';
import { CommandPalette } from './CommandPalette';

const labels = {
  title: 'Command palette',
  filterLabel: 'Search commands',
  filterPlaceholder: 'Type a command…',
  emptyText: 'No matches',
  escHint: 'Esc',
};
const items = [
  { id: 'new', label: 'New link', hint: 'N' },
  { id: 'settings', label: 'Settings', hint: '' },
];
const noop = (): void => {};
const base = {
  labels,
  query: '',
  items,
  onQueryInput: noop,
  onFilterKeyDown: noop,
  onHoverItem: noop,
  onRunItem: noop,
  onClose: noop,
};

describe('CommandPalette', () => {
  test('is a labelled dialog, closed on the server unless told otherwise', () => {
    const closed = one(byTag(renderNodes(CommandPalette, { ...base, open: false }), 'dialog'), 'd');
    expect(closed.props['aria-label']).toBe('Command palette');
    expect(closed.props['open']).toBeUndefined();
    const open = one(
      byTag(renderNodes(CommandPalette, { ...base, open: true, id: 'palette' }), 'dialog'),
      'd',
    );
    expect(open.props['open']).toBe(true);
    expect(open.props['id']).toBe('palette');
  });

  // Focus stays in the field, so the field has to say which row Enter runs: with `data-active` alone
  // the arrows moved a colour, and a screen reader was told nothing.
  describe('the field is a combobox over the rows', () => {
    const grouped = [
      { id: 'home', label: 'Home', hint: '' },
      { id: 'runs', label: 'Runs', hint: '', group: 'Pages' },
      { id: 'a b"c', label: 'Logs', hint: '', group: 'Pages' },
      { id: 'new', label: 'New', hint: '', group: 'Actions' },
    ];
    const drawn = (extra: Record<string, unknown>) => {
      const nodes = renderNodes(CommandPalette, { ...base, open: true, ...extra });
      return { nodes, field: one(byTag(nodes, 'input'), 'field').props };
    };

    test('it names its list, and the list is a listbox named by the same words', () => {
      const { nodes, field } = drawn({ activeId: 'new' });
      expect(field['role']).toBe('combobox');
      expect(field['aria-autocomplete']).toBe('list');
      expect(field['aria-expanded']).toBe('true');
      const list = one(withAttr(nodes, 'role', 'listbox'), 'listbox').props;
      expect(field['aria-controls']).toBe(list['id']);
      expect(list['aria-label']).toBe(labels.filterLabel);
    });

    test.each([
      ['a flat list', items],
      ['groups', grouped],
    ])('%s: the active descendant is the one selected option, whatever its id is', (_, rows) => {
      for (const { id, label } of rows) {
        const { nodes, field } = drawn({ items: rows, activeId: id });
        const options = withAttr(nodes, 'role', 'option');
        expect(options.map((option) => option.type)).toEqual(rows.map(() => 'button'));
        expect(new Set(options.map((option) => option.props['id'])).size).toBe(rows.length);
        const named = options.filter((o) => o.props['id'] === field['aria-activedescendant']);
        expect(named).toHaveLength(1);
        expect(withAttr(nodes, 'aria-selected', 'true')).toEqual(named);
        expect(withAttr(nodes, 'data-active', 'true')).toEqual(named);
        expect(byTag(nodesOf(named[0]), 'span')[0]?.props['children']).toBe(label);
        // The field is the palette's one Tab stop: a row is reached by the arrows, or pressed.
        expect(options.map((option) => option.props['tabindex'])).toEqual(rows.map(() => -1));
      }
    });

    test('nothing is named that is not drawn: closed, loading, no match, no active row', () => {
      const bare = { 'aria-activedescendant': undefined, 'aria-controls': undefined };
      expect(drawn({ activeId: 'new', loading: true }).field).toMatchObject({
        ...bare,
        'aria-expanded': 'false',
      });
      expect(drawn({ activeId: 'new', items: [] }).field).toMatchObject({
        ...bare,
        'aria-expanded': 'false',
      });
      expect(drawn({ activeId: 'gone' }).field['aria-activedescendant']).toBeUndefined();
      const closed = drawn({ activeId: 'new', open: false }).field;
      expect(closed['aria-activedescendant']).toBeUndefined();
      expect(closed['aria-expanded']).toBe('false');
    });

    test('a press on a row leaves focus in the field', () => {
      let prevented = 0;
      const [first] = byTag(drawn({}).nodes, 'button');
      fire(first as RenderNode, 'onMouseDown', { preventDefault: () => (prevented += 1) });
      expect(prevented).toBe(1);
    });

    // An arrow scrolls the list, the browser reports the row that lands under a still pointer as
    // entered, and the selection jumped there from the row the arrow had just reached.
    test('after an arrow, a row takes the selection only when the pointer moves', () => {
      const hovered: string[] = [];
      const { nodes } = drawn({ onHoverItem: (id: string) => hovered.push(id) });
      const [first] = byTag(nodes, 'button');
      fire(one(byTag(nodes, 'input'), 'field'), 'onKeyDown', { key: 'ArrowDown' });
      fire(first as RenderNode, 'onMouseEnter', {});
      expect(hovered).toEqual([]);
      fire(first as RenderNode, 'onMouseMove', {});
      expect(hovered).toEqual(['new']);
      fire(first as RenderNode, 'onMouseMove', {});
      expect(hovered).toEqual(['new']);
      fire(first as RenderNode, 'onMouseEnter', {});
      expect(hovered).toEqual(['new', 'new']);
    });
  });

  test('a click runs the item and a hover moves the selection, by id', () => {
    const ran: string[] = [];
    const hovered: string[] = [];
    const nodes = renderNodes(CommandPalette, {
      ...base,
      open: true,
      onRunItem: (id: string) => ran.push(id),
      onHoverItem: (id: string) => hovered.push(id),
    });
    const [first] = byTag(nodes, 'button');
    fire(first as RenderNode, 'onClick', {});
    fire(first as RenderNode, 'onMouseEnter', {});
    expect(ran).toEqual(['new']);
    expect(hovered).toEqual(['new']);
  });

  test('no items renders the empty text instead of a list, and the Esc hint is a <kbd>', () => {
    const nodes = renderNodes(CommandPalette, { ...base, open: true, items: [] });
    expect(byTag(nodes, 'ul')).toHaveLength(0);
    const said = one(byTag(nodes, 'p'), 'empty').props['children'];
    expect(typeof said === 'function' ? said() : said).toBe('No matches');
    expect(one(byTag(nodes, 'kbd'), 'esc').props['children']).toBe('Esc');
  });

  test('a cancel (Escape on a real dialog) closes through the caller, never by itself', () => {
    let closed = 0;
    const dialog = one(
      byTag(
        renderNodes(CommandPalette, { ...base, open: true, onClose: () => void closed++ }),
        'dialog',
      ),
      'd',
    );
    fire(dialog, 'onCancel', { preventDefault: noop });
    expect(closed).toBe(1);
  });
});
