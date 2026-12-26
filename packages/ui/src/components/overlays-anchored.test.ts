// `Popover` and `Menu`, run as `overlays.test.ts` runs the modal ones: the effect that dismisses on a
// press outside and on Escape, over a fake document and the elements the component refs.

import { afterEach, describe, expect, test } from 'bun:test';
import { attachRef, byTag, fire, one, renderNodes, withAttr } from '@ultimat3/core/render-nodes';
import { FakeElement, type InstalledDom, installFakeDom, keydown } from '../fake-dom-fixture';
import { clearSolidRuntime } from '../theme/runtime-slot';
import { Menu } from './Menu';
import { type Runtime, runtime } from './overlay-runtime-fixture';
import { Popover } from './Popover';

/** Popover and Menu share one effect shape: dismiss on outside pointerdown, dismiss on Escape. */
describe('the anchored overlays', () => {
  afterEach(clearSolidRuntime);

  interface Wired {
    readonly dom: InstalledDom;
    readonly outside: FakeElement;
    readonly panel: FakeElement;
    readonly closes: boolean[];
  }

  const popoverProps = (closes: boolean[]): Record<string, unknown> => ({
    open: true,
    label: 'Details',
    children: 'body',
    onOpenChange: (open: boolean) => void closes.push(open),
    trigger: (): string => 'open',
  });

  const menuProps = (closes: boolean[], items: readonly unknown[]): Record<string, unknown> => ({
    open: true,
    label: 'Actions',
    items,
    onOpenChange: (open: boolean) => void closes.push(open),
    trigger: (): string => 'open',
  });

  /** Build the two elements the component refs, install them as the document, run the effect. */
  function wire(
    rt: Runtime,
    nodes: ReturnType<typeof renderNodes>,
    panelRole: string,
    panelTag: string,
    closes: boolean[],
  ): Wired {
    const panel = new FakeElement(panelTag, { role: panelRole });
    const item = new FakeElement('button');
    panel.append(item);
    const root = new FakeElement('div');
    root.append(panel);
    const outside = new FakeElement('div');
    const page = new FakeElement('body');
    page.append(root, outside);

    const dom = installFakeDom(page);
    attachRef(nodes[0] as never, root);
    attachRef(one(withAttr(nodes, 'role', panelRole), panelRole), panel);
    rt.flush();
    return { dom, outside, panel, closes };
  }

  test('Popover moves focus into the panel and dismisses on outside pointerdown', () => {
    const rt = runtime();
    const closes: boolean[] = [];
    const nodes = renderNodes(Popover, popoverProps(closes));
    const w = wire(rt, nodes, 'dialog', 'div', closes);
    try {
      // The trap's whole job: a panel opened with nothing focusable behind it would drop focus
      // to <body> the moment it closes.
      expect(w.dom.document.activeElement).toBe(w.panel.children[0] as FakeElement);

      w.dom.document.dispatch('pointerdown', { target: w.panel.children[0] });
      expect(closes).toEqual([]);

      w.dom.document.dispatch('pointerdown', { target: w.outside });
      expect(closes).toEqual([false]);
    } finally {
      w.dom.restore();
      rt.restore();
    }
  });

  test('Popover dismisses on Escape and on nothing else', () => {
    const rt = runtime();
    const closes: boolean[] = [];
    const nodes = renderNodes(Popover, popoverProps(closes));
    const w = wire(rt, nodes, 'dialog', 'div', closes);
    try {
      w.dom.document.dispatch('keydown', keydown('a'));
      expect(closes).toEqual([]);

      w.dom.document.dispatch('keydown', keydown('Escape'));
      expect(closes).toEqual([false]);
    } finally {
      w.dom.restore();
      rt.restore();
    }
  });

  // An Escape nobody cancelled is also the platform's close request: the `<dialog>` this overlay
  // sits in raises `cancel` on the same key press, and one press closed both layers.
  for (const [name, role] of [
    ['Popover', 'dialog'],
    ['Menu', 'menu'],
  ] as const) {
    test(`${name}: Escape while open is defaultPrevented, and no other key is`, () => {
      const rt = runtime();
      const closes: boolean[] = [];
      const nodes =
        name === 'Popover'
          ? renderNodes(Popover, popoverProps(closes))
          : renderNodes(
              Menu,
              menuProps(closes, [{ id: 'edit', label: 'Edit', onSelect: (): void => undefined }]),
            );
      const w = wire(rt, nodes, role, 'div', closes);
      try {
        const other = keydown('a');
        w.dom.document.dispatch('keydown', other);
        expect(other.defaultPrevented).toBe(false);

        const pressed = keydown('Escape');
        w.dom.document.dispatch('keydown', pressed);
        expect(pressed.defaultPrevented).toBe(true);
        expect(closes).toEqual([false]);
      } finally {
        w.dom.restore();
        rt.restore();
      }
    });
  }

  test('a Menu open in a Popover: one Escape closes the Menu, the next the Popover', () => {
    const outer = runtime();
    const popover: boolean[] = [];
    const nodes = renderNodes(Popover, popoverProps(popover));
    const w = wire(outer, nodes, 'dialog', 'div', popover);
    const inner = runtime();
    try {
      const menu: boolean[] = [];
      const items = [{ id: 'edit', label: 'Edit', onSelect: (): void => undefined }];
      const menuNodes = renderNodes(Menu, menuProps(menu, items));
      const list = new FakeElement('div').append(new FakeElement('button'));
      const root = new FakeElement('div').append(list);
      w.panel.append(root);
      attachRef(menuNodes[0] as never, root);
      attachRef(one(withAttr(menuNodes, 'role', 'menu'), 'menu'), list);
      inner.flush();

      w.dom.document.dispatch('keydown', keydown('Escape'));
      expect({ menu, popover }).toEqual({ menu: [false], popover: [] });
      inner.cleanup();
      w.dom.document.dispatch('keydown', keydown('Escape'));
      expect({ menu, popover }).toEqual({ menu: [false], popover: [false] });
    } finally {
      w.dom.restore();
      inner.restore();
    }
  });

  test('Popover detaches both document listeners on cleanup', () => {
    const rt = runtime();
    const closes: boolean[] = [];
    const nodes = renderNodes(Popover, popoverProps(closes));
    const w = wire(rt, nodes, 'dialog', 'div', closes);
    try {
      rt.cleanup();

      w.dom.document.dispatch('keydown', keydown('Escape'));
      w.dom.document.dispatch('pointerdown', { target: w.outside });
      // A closed popover that still listens closes the NEXT one the user opens.
      expect(closes).toEqual([]);
    } finally {
      w.dom.restore();
      rt.restore();
    }
  });

  test('a closed Popover renders no panel and installs no listeners', () => {
    const rt = runtime();
    const closes: boolean[] = [];
    try {
      const nodes = renderNodes(Popover, { ...popoverProps(closes), open: false });
      expect(withAttr(nodes, 'role', 'dialog')).toEqual([]);
      expect(() => rt.flush()).not.toThrow();
    } finally {
      rt.restore();
    }
  });

  test('the trigger is told what it controls and whether it is expanded', () => {
    const rt = runtime();
    const closes: boolean[] = [];
    try {
      let control: Record<string, unknown> = {};
      const nodes = renderNodes(Popover, {
        ...popoverProps(closes),
        trigger: (c: Record<string, unknown>) => {
          control = c;
          return null;
        },
      });
      const panel = one(withAttr(nodes, 'role', 'dialog'), 'panel');
      expect(control['aria-expanded']).toBe(true);
      expect(control['aria-controls']).toBe(panel.props['id']);
      expect(String(control['id'])).toContain(String(panel.props['id']));
    } finally {
      rt.restore();
    }
  });

  test('a closed Popover names no aria-controls — the id it would name is not in the document', () => {
    const rt = runtime();
    const closes: boolean[] = [];
    try {
      let control: Record<string, unknown> = {};
      renderNodes(Popover, {
        ...popoverProps(closes),
        open: false,
        trigger: (c: Record<string, unknown>) => {
          control = c;
          return null;
        },
      });
      expect(control['aria-expanded']).toBe(false);
      expect(control['aria-controls']).toBeUndefined();
    } finally {
      rt.restore();
    }
  });

  test('Menu dismisses on Escape and on an outside pointerdown, then stops on cleanup', () => {
    const rt = runtime();
    const closes: boolean[] = [];
    const items = [{ id: 'edit', label: 'Edit', onSelect: (): void => undefined }];
    const nodes = renderNodes(Menu, menuProps(closes, items));
    const w = wire(rt, nodes, 'menu', 'div', closes);
    try {
      w.dom.document.dispatch('keydown', keydown('Escape'));
      w.dom.document.dispatch('pointerdown', { target: w.outside });
      expect(closes).toEqual([false, false]);

      rt.cleanup();
      w.dom.document.dispatch('keydown', keydown('Escape'));
      expect(closes).toEqual([false, false]);
    } finally {
      w.dom.restore();
      rt.restore();
    }
  });

  test('choosing an item runs its action and then closes the menu', () => {
    const rt = runtime();
    const closes: boolean[] = [];
    const order: string[] = [];
    try {
      const nodes = renderNodes(
        Menu,
        menuProps(closes, [
          { id: 'edit', label: 'Edit', icon: 'pencil', onSelect: () => order.push('edit') },
          { id: 'rm', label: 'Delete', destructive: true, onSelect: () => order.push('rm') },
        ]),
      );

      const buttons = byTag(nodes, 'button');
      expect(buttons).toHaveLength(2);
      fire(buttons[1] as never, 'onClick', {});

      expect(order).toEqual(['rm']);
      expect(closes).toEqual([false]);
      // The icon slot is decoration beside the label, and absent where no icon was given.
      expect(withAttr(nodes, 'aria-hidden', 'true').map((node) => node.props['children'])).toEqual([
        'pencil',
      ]);
    } finally {
      rt.restore();
    }
  });
});
