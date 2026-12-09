// listenOutsidePress: the opening event, and a press whose path crosses the layer, never close it;
// any other press does, once; the returned stop detaches. A stub document stands in for the DOM.

import { afterEach, describe, expect, test } from 'bun:test';
import { listenOutsidePress } from './outside-press';

type Listener = (event: Event) => void;
const listeners = new Set<Listener>();
const held = globalThis as { document?: unknown; event?: unknown };
const realDocument = held.document;

const install = (): void => {
  held.document = {
    addEventListener: (type: string, fn: Listener, capture: boolean) => {
      if (type === 'pointerdown' && capture === true) listeners.add(fn);
    },
    removeEventListener: (type: string, fn: Listener, capture: boolean) => {
      if (type === 'pointerdown' && capture === true) listeners.delete(fn);
    },
  };
};
const press = (event: Partial<Event>): void => {
  for (const fn of listeners) fn(event as Event);
};
const root = { contains: () => false } as unknown as Element;
const elsewhere = { composedPath: () => [], target: null } as Partial<Event>;

afterEach(() => {
  listeners.clear();
  held.document = realDocument;
  delete held.event;
});

describe('listenOutsidePress', () => {
  test('the event dispatching while it attaches is the opening press, never an outside one', () => {
    install();
    const opening = { ...elsewhere };
    held.event = opening;
    const closes: string[] = [];
    listenOutsidePress(
      () => root,
      () => closes.push('close'),
    );
    // Solid 2 ran the opening effect inside the click's own dispatch: the same event reaches us.
    press(opening);
    expect(closes).toEqual([]);
    press({ ...elsewhere });
    expect(closes).toEqual(['close']);
  });

  test('a press whose composed path crosses the layer is inside, even retargeted to a host', () => {
    install();
    const closes: string[] = [];
    const stop = listenOutsidePress(
      () => root,
      () => closes.push('close'),
    );
    press({ composedPath: () => [root], target: null });
    expect(closes).toEqual([]);
    stop();
    press({ ...elsewhere });
    expect(closes).toEqual([]);
    expect(listeners.size).toBe(0);
  });
});
