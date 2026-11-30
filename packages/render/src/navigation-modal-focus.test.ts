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
  /** `:disabled` by an ancestor `<fieldset>`; set, the host answers `matches()`. */
  readonly fieldsetDisabled?: boolean;
  /** Inside a dialog nested in this one; set, the host answers `closest()`. */
  readonly nested?: boolean;
  /** For an `<area>`: its map's name, and whether the image using that map is displayed. */
  readonly map?: { readonly name: string; readonly imageVisible: boolean };
}

/** A dialog over `nodes`, recording which one took focus. */
function dialogOver(nodes: readonly Node[], autofocus?: Node | readonly Node[]) {
  const focused: string[] = [];
  const named = autofocus === undefined ? [] : Array.isArray(autofocus) ? autofocus : [autofocus];
  const dialog: Record<string, unknown> = {};
  const element = (node: Node): Record<string, unknown> => ({
    tagName: node.tag ?? 'A',
    hasAttribute: (name: string) => node.attrs?.[name] !== undefined,
    getAttribute: (name: string) => node.attrs?.[name] ?? null,
    ...(node.visible === undefined ? {} : { checkVisibility: () => node.visible }),
    ...(node.boxes === undefined ? {} : { getClientRects: () => ({ length: node.boxes }) }),
    ...(node.fieldsetDisabled === undefined
      ? {}
      : {
          matches: (selector: string) =>
            selector === ':disabled' &&
            (node.fieldsetDisabled === true || node.attrs?.['disabled'] !== undefined),
        }),
    ...(node.nested === undefined && node.map === undefined
      ? {}
      : {
          closest: (selector: string) => {
            if (selector === 'map' && node.map !== undefined) {
              return { getAttribute: () => node.map?.name ?? null };
            }
            return selector === 'dialog' ? (node.nested === true ? {} : dialog) : null;
          },
        }),
    ...(node.map === undefined
      ? {}
      : {
          ownerDocument: {
            querySelector: (selector: string) =>
              selector === `img[usemap="#${node.map?.name ?? ''}"]`
                ? { tagName: 'IMG', checkVisibility: () => node.map?.imageVisible }
                : null,
          },
        }),
    focus: () => focused.push(node.id),
  });
  Object.assign(dialog, {
    querySelectorAll: (selector: string) =>
      (selector === '[autofocus]' ? named : nodes).map(element),
    focus: () => focused.push('dialog'),
  });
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

  test('a field under a disabled fieldset is passed over, as [autofocus] and in order', () => {
    const locked = { id: 'locked', fieldsetDisabled: true, visible: true };
    const name = { id: 'name', fieldsetDisabled: false, visible: true };
    expect(dialogOver([locked, name], locked)).toEqual(['name']);
  });

  test("an [autofocus] inside a nested dialog is that dialog's; the outer one's own wins", () => {
    const inner = { id: 'inner', nested: true, visible: true };
    const link = { id: 'link', nested: false, visible: true };
    const field = { id: 'field', nested: false, visible: true };
    expect(dialogOver([inner, link, field], [inner, field])).toEqual(['field']);
  });

  test('an image map area counts only while its image is displayed', () => {
    const area = (imageVisible: boolean) => ({
      id: 'hotspot',
      tag: 'AREA',
      map: { name: 'plan', imageVisible },
    });
    expect(dialogOver([area(true), { id: 'name', visible: true }])).toEqual(['hotspot']);
    expect(dialogOver([area(false), { id: 'name', visible: true }])).toEqual(['name']);
  });

  test('nothing displayed to focus: the dialog itself', () => {
    expect(dialogOver([{ id: 'back', visible: false }])).toEqual(['dialog']);
  });
});
