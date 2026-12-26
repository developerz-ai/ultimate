// What a keypress, a drop and a click actually DO — asked of the components, not of the helpers
// underneath them. The package's rule is that a rule lives in a pure module beside the `.tsx`, and
// it holds; what it never covered is the WIRING, so a component could pass the wrong selector to a
// correct helper, or never hand a dropped file to the input it renders, and nothing noticed.
//
// The tree comes from `@ultimat3/core/render-nodes` (the props an element carries) and the DOM from `fake-dom` (a
// focus that a disabled control refuses). `document` is installed only around the keyboard
// dispatch: a DOM present during a render is what `solid()` reads as "client", and it throws.

import { describe, expect, test } from 'bun:test';
import {
  attachRef,
  byTag,
  fire,
  one,
  type RenderNode,
  renderNodes,
  withAttr,
} from '@ultimat3/core/render-nodes';
import { FakeElement, installFakeDom, keydown } from '../fake-dom-fixture';
import { MENU_ITEM_SELECTOR } from '../roving';
import { Button } from './Button';
import { Checkbox } from './Checkbox';
import { Dropzone } from './Dropzone';
import { Form } from './Form';
import { Menu } from './Menu';
import { Pagination } from './Pagination';
import { Select } from './Select';
import { Switch } from './Switch';
import { Table } from './Table';
import { Tabs } from './Tabs';
import { Toast, ToastRegion } from './Toast';
import { Toolbar } from './Toolbar';

const menuItem = (id: string, disabled = false): Record<string, unknown> => ({
  id,
  label: id,
  onSelect: (): void => {},
  ...(disabled ? { disabled: true } : {}),
});

const menuProps = (items: readonly Record<string, unknown>[]): Record<string, unknown> => ({
  items,
  open: true,
  onOpenChange: (): void => {},
  trigger: (): string => 'open',
  label: 'Actions',
});

const tabindexes = (nodes: readonly RenderNode[], role: string): unknown[] =>
  withAttr(nodes, 'role', role).map((node) => node.props['tabindex']);

describe('component keyboard and form wiring', () => {
  test('the components under test compile to a JSX factory this file understands', () => {
    expect(renderNodes(Table, { caption: 'Rows', children: null }).length).toBeGreaterThan(0);
  });

  // --- finding: a disabled item made the rest of the group unreachable ------------------------

  test('Menu puts its one tab stop on the first ENABLED item, never on a disabled one', () => {
    const nodes = renderNodes(Menu, menuProps([menuItem('edit', true), menuItem('delete')]));
    // `index === 0 ? 0 : -1` put it on the disabled item, and a disabled control cannot take
    // focus — so the menu had no tab stop at all and could not be entered from the keyboard.
    expect(tabindexes(nodes, 'menuitem')).toEqual([-1, 0]);
  });

  test('Menu walks past a disabled item instead of stalling on it, through its own handler', () => {
    const nodes = renderNodes(
      Menu,
      menuProps([menuItem('edit'), menuItem('archive', true), menuItem('delete')]),
    );
    const panel = one(withAttr(nodes, 'role', 'menu'), 'role="menu" element');

    const list = new FakeElement('div', { role: 'menu' });
    const items = [
      new FakeElement('button', { role: 'menuitem', tabindex: '0' }),
      new FakeElement('button', { role: 'menuitem', tabindex: '-1', disabled: '' }),
      new FakeElement('button', { role: 'menuitem', tabindex: '-1' }),
    ];
    list.append(...items);
    const dom = installFakeDom(list);
    try {
      attachRef(panel, list);
      items[0]?.focus();
      fire(panel, 'onKeyDown', keydown('ArrowDown'));
      expect(dom.document.activeElement).toBe(items[2] as FakeElement);
    } finally {
      dom.restore();
    }
    // And the selector the component hands the helper is the one that excludes them.
    expect(list.querySelectorAll(MENU_ITEM_SELECTOR)).toHaveLength(2);
  });

  test('Tabs falls back to the first enabled tab when the selected one is disabled', () => {
    const items = [
      { id: 'one', label: 'One', panel: null, disabled: true },
      { id: 'two', label: 'Two', panel: null },
    ];
    const nodes = renderNodes(Tabs, { items, value: 'one', onChange: () => {}, label: 'Sections' });
    expect(tabindexes(nodes, 'tab')).toEqual([-1, 0]);
  });

  // --- finding: the toolbar stole arrow keys from the field it exists to hold -----------------

  test('Toolbar declines the arrow key while a text field inside it has focus', () => {
    const nodes = renderNodes(Toolbar, { children: null, label: 'Filters' });
    const strip = one(withAttr(nodes, 'role', 'toolbar'), 'role="toolbar" element');

    const search = new FakeElement('input', { type: 'search' });
    const action = new FakeElement('button');
    const element = new FakeElement('div', { role: 'toolbar' }).append(search, action);
    const dom = installFakeDom(element);
    try {
      attachRef(strip, element);
      dom.document.activeElement = search;
      const event = keydown('ArrowRight');
      fire(strip, 'onKeyDown', event);
      // Typing then pressing ArrowRight to move the caret used to move FOCUS instead, and the
      // keystroke was swallowed by `preventDefault()` on the way.
      expect(event.defaultPrevented).toBe(false);
      expect(dom.document.activeElement).toBe(search);
      expect(action.focusCount).toBe(0);
    } finally {
      dom.restore();
    }
  });

  // --- finding: the toast region was not a live region ---------------------------------------

  test('ToastRegion carries the live semantics, on the list that outlives every message', () => {
    const nodes = renderNodes(ToastRegion, { children: null, label: 'Notifications' });
    const list = one(byTag(nodes, 'ol'), '<ol>');
    expect(list.props['aria-live']).toBe('polite');
    expect(list.props['aria-atomic']).toBe('false');
    expect(one(byTag(nodes, 'section'), '<section>').props['aria-live']).toBeUndefined();
  });

  test('ToastRegion announces assertively only when the whole region is declared so', () => {
    const nodes = renderNodes(ToastRegion, {
      children: null,
      label: 'Errors',
      politeness: 'assertive',
    });
    expect(one(byTag(nodes, 'ol'), '<ol>').props['aria-live']).toBe('assertive');
  });

  test('a Toast is a plain list item: no second live region, no role stripping its listitem', () => {
    for (const tone of ['neutral', 'danger']) {
      const item = one(byTag(renderNodes(Toast, { children: 'Saved', tone }), 'li'), '<li>');
      // A live region created with its content already inside it is not announced, which is what
      // `aria-live` on the <li> produced — one brand-new region per message, each one silent.
      expect(item.props['aria-live']).toBeUndefined();
      expect(item.props['role']).toBeUndefined();
    }
  });

  // --- finding: an ARIA override froze the announced state ------------------------------------

  test('Checkbox writes aria-checked only for "mixed", the state with no attribute form', () => {
    const checked = one(
      byTag(renderNodes(Checkbox, { label: 'A', checked: true }), 'input'),
      'input',
    );
    expect(checked.props['aria-checked']).toBeUndefined();
    expect(checked.props['defaultChecked']).toBe(true);

    const mixed = one(
      byTag(renderNodes(Checkbox, { label: 'A', indeterminate: true }), 'input'),
      'input',
    );
    expect(mixed.props['aria-checked']).toBe('mixed');
  });

  test('Checkbox joins a form it does not sit in through `form`, and names none by default', () => {
    // A row checkbox in a table submits with a batch form elsewhere on the page — no script.
    const joined = one(
      byTag(
        renderNodes(Checkbox, { label: 'Row 1', name: 'ids', value: 'r1', form: 'batch' }),
        'input',
      ),
      'input',
    );
    expect(joined.props['form']).toBe('batch');
    expect(joined.props['value']).toBe('r1');
    const plain = one(byTag(renderNodes(Checkbox, { label: 'A' }), 'input'), 'input');
    expect(plain.props['form']).toBeUndefined();
  });

  test('Switch writes no aria-checked at all: role="switch" reads the native checkedness', () => {
    const input = one(byTag(renderNodes(Switch, { label: 'A', checked: true }), 'input'), 'input');
    expect(input.props['aria-checked']).toBeUndefined();
    expect(input.props['role']).toBe('switch');
    expect(input.props['defaultChecked']).toBe(true);
  });

  // --- finding: the pagination mode selector was inverted --------------------------------------

  test('Pagination pages by cursor when a cursor is present, whatever else it was given', () => {
    const cursors: string[] = [];
    const pages: number[] = [];
    const nodes = renderNodes(Pagination, {
      nextCursor: 'c1',
      page: 2,
      totalPages: 5,
      onCursor: (cursor: string) => cursors.push(cursor),
      onPage: (page: number) => pages.push(page),
    });
    // Numbered mode renders the "2 / 5" status; cursor mode renders none.
    expect(withAttr(nodes, 'aria-live')).toHaveLength(0);

    // Cursor mode with no `prevCursor` draws Next alone: a keyset page has no way back.
    const buttons = byTag(nodes, 'button');
    expect(buttons).toHaveLength(1);
    fire(buttons[0] as RenderNode, 'onClick', {});
    // The inverted selector called onPage(3) and dropped the cursor on the floor.
    expect(cursors).toEqual(['c1']);
    expect(pages).toEqual([]);
  });

  test('Pagination still numbers when it was given numbers and no cursor', () => {
    const pages: number[] = [];
    const nodes = renderNodes(Pagination, {
      page: 2,
      totalPages: 5,
      onPage: (page: number) => pages.push(page),
    });
    expect(withAttr(nodes, 'aria-live')).toHaveLength(1);
    fire(byTag(nodes, 'button')[1] as RenderNode, 'onClick', {});
    expect(pages).toEqual([3]);
  });

  // --- finding: a dropped file never reached the form ------------------------------------------

  test('Dropzone hands a drop to the real input, so the form it sits in submits the file', () => {
    const selections: unknown[] = [];
    const nodes = renderNodes(Dropzone, {
      label: 'Drop files',
      name: 'avatar',
      required: true,
      onSelect: (selection: unknown) => selections.push(selection),
    });
    const input = { files: null as unknown };
    attachRef(one(byTag(nodes, 'input'), '<input>'), input);

    const files = [{ name: 'a.png', type: 'image/png', size: 10 }];
    const dropped = Object.assign(files, { length: 1 });
    fire(one(byTag(nodes, 'label'), '<label>'), 'onDrop', {
      preventDefault: () => {},
      dataTransfer: { files: dropped },
    });

    // `onSelect` always fired; `input.files` did not, so `required` blocked the submit on a file
    // the user could see in the accepted list.
    expect(input.files).toBe(dropped);
    expect(selections).toHaveLength(1);
  });

  test('Dropzone hands the input only what it accepted — a refused file is never posted', () => {
    // A browser builds the narrowed list with `DataTransfer`; Bun has none, so the double records it.
    class FakeTransfer {
      readonly added: unknown[] = [];
      readonly items = { add: (file: unknown): number => this.added.push(file) };
      get files(): unknown {
        return Object.assign([...this.added], { length: this.added.length });
      }
    }
    const had = 'DataTransfer' in globalThis;
    Object.assign(globalThis, { DataTransfer: FakeTransfer });
    try {
      const nodes = renderNodes(Dropzone, {
        label: 'Drop files',
        name: 'avatar',
        accept: 'image/*',
        onSelect: () => undefined,
      });
      const input = { files: null as unknown };
      attachRef(one(byTag(nodes, 'input'), '<input>'), input);
      const png = { name: 'a.png', type: 'image/png', size: 10 };
      const exe = { name: 'b.exe', type: 'application/x-msdownload', size: 10 };
      fire(one(byTag(nodes, 'label'), '<label>'), 'onDrop', {
        preventDefault: () => {},
        dataTransfer: { files: Object.assign([png, exe], { length: 2 }) },
      });
      expect([...(input.files as unknown[])]).toEqual([png]);
    } finally {
      if (!had) Reflect.deleteProperty(globalThis, 'DataTransfer');
    }
  });

  // --- finding: a prop read once at setup instead of per use ------------------------------------

  test('Select reads props.value through a thunk, so a runtime can track it', () => {
    let reads = 0;
    const props = {
      name: 'status',
      options: [
        { value: 'draft', label: 'Draft' },
        { value: 'sent', label: 'Sent' },
      ],
      placeholder: 'Choose',
      get value(): string {
        reads += 1;
        return 'sent';
      },
    };
    const nodes = renderNodes(Select, props as unknown as Record<string, unknown>);
    // `const current = props.value ?? ''` reads exactly once, at setup, OUTSIDE any tracking
    // scope — which is why the selection would freeze at the first render the moment a client
    // Solid runtime is registered, and `ThemeToggle` already feeds this a signal. A thunk called
    // from the JSX reads once per use instead.
    expect(reads).toBeGreaterThan(1);
    expect(withAttr(byTag(nodes, 'option'), 'selected', true)).toHaveLength(1);
  });

  // --- finding: a focus target nothing could aim at ---------------------------------------------

  test('Form hands its error summary a ref, so the focus move it promises has a subject', () => {
    const nodes = renderNodes(Form, { children: null, error: 'Check the fields above' });
    const summary = one(withAttr(nodes, 'tabindex', '-1'), 'tabindex="-1" element');
    // `summaryId` is internal, so no caller could ever move focus here and the component never
    // did. The effect that does is DOM-only and never runs on this path — the ref is the half a
    // server render can be held to.
    expect(typeof summary.props['ref']).toBe('function');
  });

  // --- finding: the busy control disabled itself out from under the keyboard --------------------

  test('a loading Button keeps the native attribute OFF, and stays focusable', () => {
    const button = one(
      byTag(renderNodes(Button, { children: 'Save', loading: true }), 'button'),
      'b',
    );
    // `disabled` moves focus to <body>, exempts the control from the contrast minimum, announces
    // no reason, and still does not prevent the double write — that race is on the server.
    expect(button.props['disabled']).toBeUndefined();
    expect(button.props['aria-disabled']).toBe('true');
    expect(button.props['aria-busy']).toBe('true');
  });

  test('an explicitly disabled Button still carries the native attribute', () => {
    const button = one(
      byTag(renderNodes(Button, { children: 'Save', disabled: true }), 'button'),
      'b',
    );
    expect(button.props['disabled']).toBe(true);
    expect(button.props['aria-busy']).toBe('false');
  });

  test('a loading Button refuses the click, so aria-disabled is not the only thing stopping it', () => {
    const clicks: number[] = [];
    const prevented: number[] = [];
    const event = { preventDefault: (): void => void prevented.push(1) };

    const busy = one(
      byTag(
        renderNodes(Button, { children: 'Save', loading: true, onClick: () => clicks.push(1) }),
        'button',
      ),
      'b',
    );
    fire(busy, 'onClick', event);
    // `aria-disabled` is advisory and changes nothing about what the browser does with the click.
    expect(clicks).toEqual([]);
    // `preventDefault` is what stops a type="submit" reaching its form.
    expect(prevented).toEqual([1]);
  });

  test('an idle Button calls the caller’s handler, in both of Solid’s two forms', () => {
    const seen: unknown[] = [];
    const plain = one(
      byTag(renderNodes(Button, { children: 'Save', onClick: () => seen.push('plain') }), 'button'),
      'b',
    );
    fire(plain, 'onClick', {});

    // `onClick={[save, id]}` is Solid's bound form, and a component that only called the function
    // form would drop every one of them in silence.
    const bound = one(
      byTag(
        renderNodes(Button, {
          children: 'Save',
          onClick: [(data: string) => seen.push(data), 'post-1'],
        }),
        'button',
      ),
      'b',
    );
    fire(bound, 'onClick', {});

    expect(seen).toEqual(['plain', 'post-1']);
  });

  // --- finding: a focusable box with no name (2026/11/11 slice 15 T3, deferred) ---------------

  test('Table: the scroll stop is named, and the table is still named by its caption', () => {
    const nodes = renderNodes(Table, { caption: 'Rows', children: null });
    const scroller = one(byTag(nodes, 'section'), '<section>');
    // A <section> with no name is generic: Tab landed on it and a screen reader said nothing.
    // The name sits on the box, never on the <table>, so the caption still names the table.
    expect(scroller.props['aria-label']).toBe('Rows');
    expect(scroller.props['tabindex']).toBe('0');
    expect(one(byTag(nodes, 'caption'), '<caption>').props['children']).toBe('Rows');
  });
});
