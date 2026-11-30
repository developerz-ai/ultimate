// Where a route-presented modal puts focus: the `[autofocus]` element, else the first focusable
// thing the dialog DISPLAYS, else the dialog itself. An element under `display: none` has no box
// and refuses focus, so counting it left focus where it was (outside the dialog's content).

import { describe, expect, test } from 'bun:test';
import { focusInto } from './navigation-modal-frame';

interface Node {
  readonly id: string;
  readonly attrs?: Record<string, string>;
  /** `tagName`, upper case as the DOM answers it; `A` when left out. */
  readonly tag?: string;
  /** `checkVisibility()`'s answer; absent, the engine has none. */
  readonly visible?: boolean;
  /** How many boxes `getClientRects()` answers; absent, it has none either. */
  readonly boxes?: number;
}

/** A dialog over `nodes`, recording which one took focus. */
function dialogOver(nodes: readonly Node[], autofocus?: Node) {
  const focused: string[] = [];
  const element = (node: Node) => ({
    tagName: node.tag ?? 'A',
    hasAttribute: (name: string) => node.attrs?.[name] !== undefined,
    getAttribute: (name: string) => node.attrs?.[name] ?? null,
    ...(node.visible === undefined ? {} : { checkVisibility: () => node.visible }),
    ...(node.boxes === undefined ? {} : { getClientRects: () => ({ length: node.boxes }) }),
    focus: () => focused.push(node.id),
  });
  const dialog = {
    querySelector: (selector: string) =>
      selector === '[autofocus]' && autofocus !== undefined ? element(autofocus) : null,
    querySelectorAll: () => nodes.map(element),
    focus: () => focused.push('dialog'),
  };
  focusInto(dialog as unknown as HTMLDialogElement);
  return focused;
}

describe('focusInto', () => {
  test('passes over what the dialog does not display, by checkVisibility()', () => {
    expect(
      dialogOver([
        { id: 'back', visible: false },
        { id: 'name', visible: true },
      ]),
    ).toEqual(['name']);
  });

  test('an engine without checkVisibility() is asked for a box', () => {
    expect(
      dialogOver([
        { id: 'back', boxes: 0 },
        { id: 'name', boxes: 1 },
      ]),
    ).toEqual(['name']);
  });

  test('disabled, tabindex -1 and hidden inputs are skipped; a host with no layout counts the rest', () => {
    expect(
      dialogOver([
        { id: 'off', attrs: { disabled: '' } },
        { id: 'minus', attrs: { tabindex: '-1' } },
        { id: 'hidden', attrs: { type: 'hidden' } },
        { id: 'name' },
      ]),
    ).toEqual(['name']);
  });

  test('[autofocus] wins when displayed, and is passed over when not', () => {
    expect(dialogOver([{ id: 'name', visible: true }], { id: 'pick', visible: true })).toEqual([
      'pick',
    ]);
    expect(dialogOver([{ id: 'name', visible: true }], { id: 'pick', visible: false })).toEqual([
      'name',
    ]);
  });

  test('a disabled [autofocus] is passed over, and an image map area counts without a box', () => {
    expect(
      dialogOver([{ id: 'name', visible: true }], {
        id: 'off',
        visible: true,
        attrs: { disabled: '' },
      }),
    ).toEqual(['name']);
    expect(dialogOver([{ id: 'hotspot', tag: 'AREA', visible: false }])).toEqual(['hotspot']);
  });

  test('nothing displayed to focus: the dialog itself', () => {
    expect(dialogOver([{ id: 'back', visible: false }])).toEqual(['dialog']);
  });
});
