// `Dialog` and `Drawer` against what the browser does to a `<dialog>` on its own, under a real
// Solid: it fires `cancel` for a file picker inside, and after one refused Escape it closes the
// element whatever the page says. `open` is the owner's, so the element follows it, never leads.

import { afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { attachRef, byTag, fire, nodesOf, one } from '@ultimat3/core/render-nodes';
import { browserSolid, runtimeOf, type Solid } from '../browser-fake-fixture';
import { FakeElement, type InstalledDom, installFakeDom, keydown } from '../fake-dom-fixture';
import { clearSolidRuntime, setSolidRuntime } from '../theme/runtime-slot';
import { Dialog } from './Dialog';
import { Drawer } from './Drawer';
import { openLayer } from './open-layers';

/** A `<dialog>` that opens and closes, and holds one field. `closes` queues as the browser does. */
class FakeDialog extends FakeElement {
  open = false;
  shown = 0;
  readonly field = new FakeElement('input');
  constructor() {
    super('dialog');
    this.append(new FakeElement('button'), this.field);
  }
  showModal(): void {
    this.open = true;
    this.shown += 1;
    this.children[0]?.focus();
  }
  close(): void {
    this.open = false;
  }
}

describe.each([
  ['Dialog', Dialog],
  ['Drawer', Drawer],
] as const)('%s, closed by the browser', (_, Component) => {
  let solid: Solid;
  let dom: InstalledDom | undefined;
  beforeAll(async () => {
    solid = await browserSolid();
  });
  afterEach(() => {
    dom?.restore();
    dom = undefined;
    clearSolidRuntime();
  });

  /** `refuse`: the owner keeps `open` true whatever it is asked. */
  const mount = (refuse: () => boolean) => {
    setSolidRuntime(runtimeOf(solid));
    const element = new FakeDialog();
    dom = installFakeDom(new FakeElement('body').append(element));
    // One field of a larger state, as an app keeps it: a write to another field changes no answer.
    const [state, setState] = solid.createSignal({ open: true, writes: 0 });
    const setOpen = (open: boolean) => setState((now) => ({ ...now, open }));
    let asked = 0;
    let dispose = (): void => undefined;
    let node: ReturnType<typeof nodesOf>[number] | undefined;
    solid.createRoot((done) => {
      dispose = done;
      node = one(
        byTag(
          nodesOf(
            Component({
              get open() {
                return state().open;
              },
              title: 'Upload',
              children: 'body',
              onClose: () => {
                asked += 1;
                if (!refuse()) setOpen(false);
              },
            }),
          ),
          'dialog',
        ),
        '<dialog>',
      );
      attachRef(node, element);
    });
    solid.flush();
    const dispatch = (
      name: 'onCancel' | 'onClose',
      event: Record<string, unknown> = {},
    ): boolean => {
      let prevented = false;
      fire(node ?? expect.unreachable('no <dialog>'), name, {
        target: element,
        cancelable: true,
        preventDefault: () => (prevented = true),
        ...event,
      });
      return prevented;
    };
    const send = (name: 'onCancel' | 'onClose', event: Record<string, unknown> = {}): boolean => {
      const prevented = dispatch(name, event);
      solid.flush();
      return prevented;
    };
    /** Escape as Chrome sends it: refusable once, and after that a notice before it closes. */
    const pressEscape = (cancelable: boolean): void => {
      if (send('onCancel', { cancelable })) return;
      element.close();
      send('onClose');
    };
    return {
      element,
      pressEscape,
      dispatch,
      send,
      asked: () => asked,
      setOpen: (next: boolean) => {
        setOpen(next);
        solid.flush();
      },
      writeElsewhere: () => {
        setState((now) => ({ ...now, writes: now.writes + 1 }));
        solid.flush();
      },
      focused: () => dom?.document.activeElement,
      dispose: () => dispose(),
    };
  };

  // The first Escape after a load is not cancelable in Chrome. The owner is asked in that event:
  // what is typed while the native `close` is still a task away would land on nobody.
  test('a non-cancelable Escape asks the owner in the cancel itself, once', () => {
    const view = mount(() => false);
    expect(view.dispatch('onCancel', { cancelable: false })).toBe(false);
    expect(view.asked()).toBe(1);
    solid.flush();
    expect(view.element.open).toBe(false);
    view.send('onClose');
    expect(view.asked()).toBe(1);
    view.dispose();
  });

  test('a refused non-cancelable Escape reopens with its focus and asks only once', () => {
    const view = mount(() => true);
    view.element.field.focus();
    expect(view.send('onCancel', { cancelable: false })).toBe(false);
    expect({ asked: view.asked(), shown: view.element.shown }).toEqual({ asked: 1, shown: 1 });
    // The native close a task later asks no one else: the owner said no already.
    view.element.close();
    expect(view.send('onClose')).toBe(false);
    expect({ asked: view.asked(), shown: view.element.shown }).toEqual({ asked: 1, shown: 2 });
    expect(view.element.open).toBe(true);
    expect(view.focused()).toBe(view.element.field);
    // Reopened: the notice is spent, so the next close of its own is asked about like any other.
    view.element.close();
    expect(view.send('onClose')).toBe(false);
    expect(view.asked()).toBe(2);
    expect(view.element.open).toBe(true);
    view.dispose();
  });

  // The notice is a request like any other: after the component is gone, no owner to tell. A
  // cancelable one too: its handler asks the owner within the event itself either way.
  test('taken off the page, a cancel asks nobody, cancelable or not', () => {
    const view = mount(() => false);
    view.dispose();
    expect(view.send('onCancel', { cancelable: false })).toBe(false);
    expect(view.asked()).toBe(0);
    expect(view.element.open).toBe(true);
    expect(view.send('onCancel', { cancelable: true })).toBe(false);
    expect(view.asked()).toBe(0);
  });

  test('a file picker dismissed inside it closes nothing, cancelable or not', () => {
    const view = mount(() => false);
    expect(view.send('onCancel', { target: view.element.field })).toBe(false);
    // The file input's own notice, cancelable or not: the target guard comes first, so nobody asks.
    expect(view.send('onCancel', { target: view.element.field, cancelable: false })).toBe(false);
    expect(view.asked()).toBe(0);
    expect(view.element.open).toBe(true);
    view.dispose();
  });

  // The notice cannot be refused, so the owner is asked and the browser closes it whatever it says:
  // a refusal is a reopen, shown on the `close` that follows, with the focus it held taken back.
  test('a second Escape past a refusal asks once more in the notice, and the `close` reopens it', () => {
    const view = mount(() => true);
    view.element.field.focus();
    view.pressEscape(true);
    expect({ asked: view.asked(), shown: view.element.shown }).toEqual({ asked: 1, shown: 1 });
    view.pressEscape(false);
    expect({ asked: view.asked(), shown: view.element.shown }).toEqual({ asked: 2, shown: 2 });
    expect(view.element.open).toBe(true);
    expect(view.focused()).toBe(view.element.field);
    view.dispose();
  });

  test('a close the owner accepts closes it, once, and it opens again', () => {
    let refuse = true;
    const view = mount(() => refuse);
    view.element.field.focus();
    view.pressEscape(true);
    refuse = false;
    view.pressEscape(false);
    expect({ asked: view.asked(), shown: view.element.shown }).toEqual({ asked: 2, shown: 1 });
    expect(view.element.open).toBe(false);
    view.setOpen(true);
    expect({ open: view.element.open, shown: view.element.shown }).toEqual({
      open: true,
      shown: 2,
    });
    // Focus was the last opening's: this one starts where `showModal()` puts it.
    expect(view.focused()).toBe(view.element.children[0]);
    view.dispose();
  });

  // A `<form method="dialog">` in the body closes the element and tells nobody: `open` stayed true,
  // and setting it to true again was no change, so the dialog could not be opened a second time.
  test('a form that closes it tells the owner', () => {
    const view = mount(() => false);
    view.element.close();
    view.send('onClose');
    expect(view.asked()).toBe(1);
    view.setOpen(true);
    expect(view.element.open).toBe(true);
    view.dispose();
  });

  test('closed by its owner, the `close` that follows asks nobody', () => {
    const view = mount(() => true);
    view.setOpen(false);
    view.send('onClose');
    expect(view.asked()).toBe(0);
    // Opened again before the browser got to say it had closed.
    view.setOpen(true);
    view.send('onClose');
    expect({ asked: view.asked(), shown: view.element.shown }).toEqual({ asked: 0, shown: 2 });
    view.dispose();
  });

  // An app that takes an open one off the page closes it first, for the browser to give the focus
  // back. The `close` comes a task later: asked then, the owner closed what it had opened since.
  test('taken off the page while open, the `close` that follows asks nobody', () => {
    const view = mount(() => false);
    view.element.close();
    view.dispose();
    view.send('onClose');
    expect({ asked: view.asked(), shown: view.element.shown }).toEqual({ asked: 0, shown: 1 });
  });

  test('a write that leaves `open` as it was does not put it over the layer open inside it', () => {
    const view = mount(() => false);
    const closed: string[] = [];
    openLayer(
      () => undefined,
      () => void closed.push('menu'),
    );
    view.writeElsewhere();
    dom?.document.dispatch('keydown', keydown('Escape'));
    expect(closed).toEqual(['menu']);
    view.dispose();
  });

  test('open over a layer, Escape is not that layer’s, and is the browser’s to answer', () => {
    const closed: string[] = [];
    const body = new FakeElement('body');
    const view = mount(() => false);
    const document = dom?.document ?? expect.unreachable('no document');
    const press = (): boolean => {
      const event = keydown('Escape');
      document.dispatch('keydown', event);
      return event.defaultPrevented;
    };
    view.setOpen(false);
    openLayer(
      () => body as unknown as Element,
      () => void closed.push('popover'),
    );
    view.setOpen(true);
    expect(press()).toBe(false);
    expect(closed).toEqual([]);
    view.setOpen(false);
    expect(press()).toBe(true);
    expect(closed).toEqual(['popover']);
    view.dispose();
  });
});
