// The drawing without Solid, held to the one with it: the same tree for the same toast, one node per
// toast id, and the three pause seams on the element the events reach. The classes and the browser's
// own half (focus, the live region, the bars at the edge) are in
// `packages/cli/e2e/ui-draw-toasts.e2e.test.ts`: under `bun test` a stylesheet has no class names.

import { afterEach, describe, expect, test } from 'bun:test';
import { isRenderNode } from '@ultimat3/core/render-nodes';
import { FakeElement, installFakeDom } from '../fake-dom-fixture';
import { TOAST_MAX_VISIBLE, type ToastInput } from '../toast/toast-state';
import { INERT_TOAST_ENV, type ToastEnv, type ToastStore, toastStore } from '../toast/toast-store';
import { drawToasts } from './draw-toasts';
import { Toaster } from './Toaster';
import { TONES } from './variants';

interface Tree {
  readonly tag: string;
  readonly attributes: Readonly<Record<string, string>>;
  readonly text: string;
  readonly children: readonly Tree[];
}

const DISMISS = 'Dismiss';

let restore: (() => void) | undefined;
afterEach(() => {
  restore?.();
  restore = undefined;
});

/** The region as the server left it on the page, in a document of its own. */
const drawn = (store: ToastStore, ...left: readonly FakeElement[]) => {
  const list = new FakeElement('ol').append(...left);
  const region = new FakeElement('section').append(list);
  const dom = installFakeDom(region);
  restore = dom.restore;
  const stop = drawToasts(region as never, { store, dismissLabel: DISMISS });
  return { list, stop, document: dom.document };
};

const buttons = (row: FakeElement | undefined): FakeElement[] =>
  row?.querySelectorAll('button') ?? [];
const messages = (list: FakeElement): string[] =>
  list.children.map((row) => row.querySelectorAll('div')[1]?.text ?? '');

const treeOfElement = (el: FakeElement): Tree => {
  const { class: _class, ...attributes } = el.attrs;
  return {
    tag: el.tagName.toLowerCase(),
    attributes,
    text: el.text,
    children: el.children.map(treeOfElement),
  };
};

/** What a component renders, as `treeOfElement` writes it: no classes, no handlers. */
const treesOf = (value: unknown): (Tree | string)[] => {
  if (Array.isArray(value)) return value.flatMap(treesOf);
  if (typeof value === 'function') return treesOf(value());
  if (typeof value === 'string') return [value];
  if (!isRenderNode(value)) return [];
  const { type, props } = value;
  if (typeof type === 'function') return treesOf(type(props));
  const inside = treesOf(props['children']);
  const attributes = Object.entries(props).filter(
    ([name, held]) =>
      !/^(children|class|ref|on[A-Z].*)$/.test(name) && held !== undefined && held !== false,
  );
  return [
    {
      tag: type,
      attributes: Object.fromEntries(attributes.map(([name, held]) => [name, String(held)])),
      text: inside.filter((one) => typeof one === 'string').join(''),
      children: inside.filter((one) => typeof one !== 'string'),
    },
  ];
};

describe('drawToasts draws what Toaster draws', () => {
  const inputs: readonly (readonly [string, ToastInput])[] = [
    ['a message alone', { message: 'Saved' }],
    ['a title', { message: 'It is live', title: 'Published' }],
    ['an action', { message: 'Deleted', action: { label: 'Undo', onAction: () => undefined } }],
    ...TONES.map((tone) => [`the ${tone} tone`, { message: 'Saved', tone }] as const),
  ];

  test.each(inputs)('%s', (_, input) => {
    const store = toastStore(INERT_TOAST_ENV);
    store.show(input);
    const [region] = treesOf(Toaster({ store, label: 'Notifications', dismissLabel: DISMISS }));
    if (region === undefined || typeof region === 'string') expect.unreachable('no region');
    const wanted = region.children[0]?.children;
    expect(wanted).toHaveLength(1);

    expect(drawn(store).list.children.map(treeOfElement)).toEqual([...(wanted ?? [])]);
  });
});

describe('drawToasts keeps the list on the store', () => {
  test('a toast is in the list when show() returns, the first one after the page loaded too', () => {
    const store = toastStore(INERT_TOAST_ENV);
    const { list } = drawn(store);
    expect(list.children).toEqual([]);
    store.show({ message: 'Saved' });
    expect(messages(list)).toEqual(['Saved']);
  });

  test('a toast shown before the region was taken over is drawn then, and nothing else is left', () => {
    const store = toastStore(INERT_TOAST_ENV);
    store.show({ message: 'Early' });
    expect(messages(drawn(store, new FakeElement('li')).list)).toEqual(['Early']);
  });

  test('a new toast leaves the survivor its node, and the focus on its button', () => {
    const store = toastStore(INERT_TOAST_ENV);
    store.show({ message: 'one' });
    const { list, document } = drawn(store);
    const [first] = list.children;
    const [close] = buttons(first);
    close?.focus();
    store.show({ message: 'two' });
    store.show({ message: 'one' });
    expect(messages(list)).toEqual(['one', 'two']);
    expect(list.children[0]).toBe(first as FakeElement);
    expect(document.activeElement).toBe(close as FakeElement);
  });

  test('the ones over the cap wait, and surface in the order they arrived', () => {
    const store = toastStore(INERT_TOAST_ENV);
    const { list } = drawn(store);
    for (const message of ['one', 'two', 'three', 'four', 'five']) store.show({ message });
    expect(list.children).toHaveLength(TOAST_MAX_VISIBLE);
    buttons(list.children[1])[0]?.dispatch('click', {});
    expect(messages(list)).toEqual(['one', 'three', 'four']);
  });

  test('taking the action runs it once and answers the offer', () => {
    const store = toastStore(INERT_TOAST_ENV);
    const undone: number[] = [];
    store.show({ message: 'Deleted', action: { label: 'Undo', onAction: () => undone.push(1) } });
    const { list } = drawn(store);
    expect(buttons(list.children[0])).toHaveLength(2);
    buttons(list.children[0])[0]?.dispatch('click', {});
    expect(undone).toEqual([1]);
    expect(list.children).toEqual([]);
  });

  test('pointer and focus each stop the dwell, and the last one to leave starts it again', () => {
    let now = 0;
    let due: (() => void) | undefined;
    const env: ToastEnv = {
      ...INERT_TOAST_ENV,
      now: () => now,
      setTimer: (fn) => {
        due = fn;
        return 1;
      },
      clearTimer: () => {
        due = undefined;
      },
    };
    const store = toastStore(env);
    const { list } = drawn(store);
    store.show({ message: 'Saved' });
    for (const [stops, starts] of [
      ['mouseover', 'mouseout'],
      ['focusin', 'focusout'],
    ] as const) {
      expect(due).toBeDefined();
      list.dispatch(stops, {});
      expect(due).toBeUndefined();
      now += 60_000;
      list.dispatch(starts, {});
    }
    list.dispatch('mouseover', {});
    list.dispatch('focusin', {});
    list.dispatch('mouseout', {});
    expect(due).toBeUndefined();
    list.dispatch('focusout', {});
    now += 60_000;
    due?.();
    expect(list.children).toEqual([]);
  });

  test('the stop takes its toasts and its listeners off, and later ones are not drawn', () => {
    const store = toastStore(INERT_TOAST_ENV);
    const { list, stop } = drawn(store);
    store.show({ message: 'Saved' });
    stop();
    expect(list.children).toEqual([]);
    store.show({ message: 'Late' });
    expect(list.children).toEqual([]);
    expect([...list.listeners.values()].map((held) => held.size)).toEqual([0, 0, 0, 0]);
  });
});
