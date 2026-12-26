// The four overlays do their real work in an effect, and an effect never runs on the inert server
// path — so `showModal()`, the outside-click dismissal, Escape, and the focus trap were all
// unexercised. This file registers a runtime that queues effects and runs them after the tree
// exists (Solid's order), attaches a `fake-dom` element to each `ref`, and then asks what the
// component actually did.

import { afterEach, beforeAll, describe, expect, test } from 'bun:test';
import {
  attachRef,
  byTag,
  fire,
  nodesOf,
  one,
  renderNodes,
  withAttr,
} from '@ultimat3/core/render-nodes';
import { browserSolid, runtimeOf, type Solid } from '../browser-fake-fixture';
import { FakeElement, installFakeDom, keydown } from '../fake-dom-fixture';
import { clearSolidRuntime, setSolidRuntime } from '../theme/runtime-slot';
import { Dialog } from './Dialog';
import { Drawer } from './Drawer';
import { Menu } from './Menu';
import { openLayer } from './open-layers';
import { runtime } from './overlay-runtime-fixture';
import { Popover } from './Popover';

/** The `<dialog>` API the two modal components use, and nothing else. */
interface FakeDialog {
  open: boolean;
  readonly calls: string[];
  showModal(): void;
  close(): void;
}

function fakeDialog(open = false): FakeDialog {
  const dialog: FakeDialog = {
    open,
    calls: [],
    showModal(): void {
      dialog.calls.push('showModal');
      dialog.open = true;
    },
    close(): void {
      dialog.calls.push('close');
      dialog.open = false;
    },
  };
  return dialog;
}

describe('the modal overlays', () => {
  afterEach(clearSolidRuntime);

  for (const [name, Component] of [
    ['Dialog', Dialog],
    ['Drawer', Drawer],
  ] as const) {
    describe(name, () => {
      const props = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
        open: true,
        title: 'Confirm',
        children: 'body',
        onClose: (): void => undefined,
        ...extra,
      });

      test('opens the native dialog in the top layer once the tree exists', () => {
        const rt = runtime();
        try {
          const nodes = renderNodes(Component, props());
          const element = fakeDialog();
          attachRef(one(byTag(nodes, 'dialog'), '<dialog>'), element);
          // The effect is DOM work; it has not run during the render.
          expect(element.calls).toEqual([]);

          rt.flush();
          expect(element.calls).toEqual(['showModal']);
          // Idempotent: a second pass must not re-open an already-open dialog.
          rt.flush();
          expect(element.calls).toEqual(['showModal']);
        } finally {
          rt.restore();
        }
      });

      test('closes a dialog the browser still has open when open goes false', () => {
        const rt = runtime();
        try {
          const nodes = renderNodes(Component, props({ open: false }));
          const element = fakeDialog(true);
          attachRef(one(byTag(nodes, 'dialog'), '<dialog>'), element);

          rt.flush();
          expect(element.calls).toEqual(['close']);
        } finally {
          rt.restore();
        }
      });

      test('an unattached ref is a no-op, not a crash on the server', () => {
        const rt = runtime();
        try {
          renderNodes(Component, props());
          expect(() => rt.flush()).not.toThrow();
        } finally {
          rt.restore();
        }
      });

      test('Escape closes through onCancel, and the default close is prevented first', () => {
        const rt = runtime();
        try {
          let closed = 0;
          let prevented = 0;
          const nodes = renderNodes(Component, props({ onClose: () => (closed += 1) }));
          fire(one(byTag(nodes, 'dialog'), '<dialog>'), 'onCancel', {
            preventDefault: () => (prevented += 1),
          });
          // The component owns the close, so the platform's own must not race it.
          expect(prevented).toBe(1);
          expect(closed).toBe(1);
        } finally {
          rt.restore();
        }
      });

      test('a click on the panel is not a click on the backdrop', () => {
        const rt = runtime();
        try {
          let closed = 0;
          const nodes = renderNodes(Component, props({ onClose: () => (closed += 1) }));
          const dialogNode = one(byTag(nodes, 'dialog'), '<dialog>');
          const element = fakeDialog();
          attachRef(dialogNode, element);

          fire(dialogNode, 'onPointerDown', { target: { not: 'the dialog' } });
          fire(dialogNode, 'onClick', { target: { not: 'the dialog' } });
          expect(closed).toBe(0);

          // A drag-select begun in the panel and released on the backdrop is not a dismissal.
          fire(dialogNode, 'onPointerDown', { target: { not: 'the dialog' } });
          fire(dialogNode, 'onClick', { target: element });
          expect(closed).toBe(0);

          fire(dialogNode, 'onPointerDown', { target: element });
          fire(dialogNode, 'onClick', { target: element });
          expect(closed).toBe(1);
        } finally {
          rt.restore();
        }
      });

      test('the close button asks its owner', () => {
        const rt = runtime();
        try {
          let closed = 0;
          const nodes = renderNodes(Component, props({ onClose: () => (closed += 1) }));
          fire(one(byTag(nodes, 'button'), 'close button'), 'onClick', {});
          expect(closed).toBe(1);
        } finally {
          rt.restore();
        }
      });

      test('the title is the accessible name, wired to the heading it rendered', () => {
        const rt = runtime();
        try {
          const nodes = renderNodes(Component, props());
          const heading = one(byTag(nodes, 'h2'), 'dialog heading');
          expect(heading.props['children']).toBe('Confirm');
          expect(one(byTag(nodes, 'dialog'), '<dialog>').props['aria-labelledby']).toBe(
            heading.props['id'],
          );
        } finally {
          rt.restore();
        }
      });

      test('the footer is absent unless given', () => {
        const rt = runtime();
        try {
          expect(byTag(renderNodes(Component, props()), 'footer')).toEqual([]);
          expect(
            one(byTag(renderNodes(Component, props({ footer: 'ok' })), 'footer'), 'footer').props[
              'children'
            ],
          ).toBe('ok');
        } finally {
          rt.restore();
        }
      });
    });
  }

  test('Dialog can refuse backdrop dismissal, which Drawer never offers', () => {
    const rt = runtime();
    try {
      let closed = 0;
      const nodes = renderNodes(Dialog, {
        open: true,
        title: 'Delete everything',
        children: 'body',
        dismissOnBackdrop: false,
        onClose: () => (closed += 1),
      });
      const dialogNode = one(byTag(nodes, 'dialog'), '<dialog>');
      const element = fakeDialog();
      attachRef(dialogNode, element);

      fire(dialogNode, 'onClick', { target: element });
      expect(closed).toBe(0);
    } finally {
      rt.restore();
    }
  });
});

// Under a real Solid: an effect there runs again whenever what `open` READS was written, the same
// answer included. A panel open by one field of a larger state reopened on every other write to it.
describe('a write that leaves `open` as it was', () => {
  let solid: Solid;
  beforeAll(async () => {
    solid = await browserSolid();
  });
  afterEach(clearSolidRuntime);

  for (const name of ['Popover', 'Menu'] as const) {
    test(`${name}: keeps focus where it is, and its place under the layer open inside it`, () => {
      setSolidRuntime(runtimeOf(solid));
      const first = new FakeElement('button');
      const second = new FakeElement('button');
      const panel = new FakeElement('div').append(first, second);
      const root = new FakeElement('div').append(panel);
      const dom = installFakeDom(new FakeElement('body').append(root));
      const [state, setState] = solid.createSignal({ open: true, count: 0 });
      const closes: string[] = [];
      let dispose = (): void => undefined;
      try {
        solid.createRoot((done) => {
          dispose = done;
          const shared = {
            get open() {
              return state().open;
            },
            label: name,
            onOpenChange: () => void closes.push(name),
            trigger: () => 'open',
          };
          const nodes = nodesOf(
            name === 'Popover'
              ? Popover(Object.assign(shared, { children: 'body' }) as never)
              : Menu(Object.assign(shared, { items: [] }) as never),
          );
          attachRef(nodes[0] as never, root);
          attachRef(
            one(withAttr(nodes, 'role', name === 'Popover' ? 'dialog' : 'menu'), 'panel'),
            panel,
          );
        });
        solid.flush();
        expect(dom.document.activeElement).toBe(first);
        second.focus();
        const inner = openLayer(
          () => undefined,
          () => void closes.push('inner'),
        );

        setState({ open: true, count: 1 });
        solid.flush();
        expect(dom.document.activeElement).toBe(second);
        dom.document.dispatch('keydown', keydown('Escape'));
        expect(closes).toEqual(['inner']);
        inner();
        dom.document.dispatch('keydown', keydown('Escape'));
        expect(closes).toEqual(['inner', name]);
      } finally {
        dispose();
        dom.restore();
      }
    });
  }
});
