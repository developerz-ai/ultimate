/**
 * The elements whose JSX props are STATE and no HTML attribute: a `<textarea>` holds its value as
 * text, a `<select>` marks an option, and `defaultValue` is spelled `value` on the wire. An app's
 * types are Solid's, which accept all of them, and the parser drops an attribute it does not know
 * without a word: an edit form then shows an empty box, and saving it erases the row.
 *
 * Read as Solid's own server reads them (`form-element.test.ts` compares the two), with one
 * difference: beside a `value`, a `defaultValue` loses. Solid's client sets the value after it
 * hydrates; a page here never does, so what goes out has to be what is shown.
 */

import { escapeHtml } from '@ultimat3/core';
import type { JsxProps } from './jsx';

/** Per element: the prop that is its state, and the `default…` spelling of the same thing. */
const STATE: ReadonlyMap<string, readonly (readonly [state: string, initial: string])[]> = new Map([
  [
    'input',
    [
      ['value', 'defaultValue'],
      ['checked', 'defaultChecked'],
    ],
  ],
  ['textarea', [['value', 'defaultValue']]],
  ['select', []],
  ['option', [['selected', 'defaultSelected']]],
  ['audio', [['muted', 'defaultMuted']]],
  ['video', [['muted', 'defaultMuted']]],
]);

/** A `<select value>` being rendered. Its options are marked in tree order. */
export interface SelectState {
  readonly value: unknown;
  /** One value names one option, and an option that says `selected` itself ends that search. */
  decided: boolean;
}

export interface FormElement {
  /** The props that ARE attributes. */
  readonly attributes: JsxProps;
  /** A `<textarea>`'s text, escaped; absent when it was given none and its children stand. */
  readonly text?: string;
  /** What the options inside a `<select>` are held against. */
  readonly select?: SelectState;
}

const given = (value: unknown): boolean =>
  value !== undefined && value !== null && typeof value !== 'function';

const own = (props: JsxProps, name: string): unknown =>
  Object.hasOwn(props, name) ? props[name] : undefined;

/** `props` with every `default…` folded into the state it stands for; the same object if none is. */
function folded(
  pairs: readonly (readonly [state: string, initial: string])[],
  props: JsxProps,
): JsxProps {
  let out: Record<string, unknown> | undefined;
  for (const [state, initial] of pairs) {
    if (!Object.hasOwn(props, initial)) continue;
    const { [initial]: fallback, ...rest } = out ?? props;
    out = given(own(rest, state)) ? rest : { ...rest, [state]: fallback };
  }
  return out ?? props;
}

/** How `type` reads its props, or `undefined` for an element that has no state: every other one. */
export function formElement(type: string, props: JsxProps): FormElement | undefined {
  const pairs = STATE.get(type);
  if (pairs === undefined) return undefined;
  const attributes = folded(pairs, props);
  if (type !== 'textarea' && type !== 'select') return { attributes };
  const { value, ...rest } = attributes;
  if (!given(value)) return { attributes: rest };
  if (type === 'select') return { attributes: rest, select: { value, decided: false } };
  // The parser drops ONE line break right after the tag, so a value that opens with one gets another.
  const text = String(value);
  return { attributes: rest, text: `${/^[\r\n]/.test(text) ? '\n' : ''}${escapeHtml(text)}` };
}

/** Whether the option holding `value` is the one, or one of those, `select` names. */
export function marksOption(select: SelectState, value: unknown): boolean {
  if (!given(value)) return false;
  const label = String(value);
  if (Array.isArray(select.value)) {
    return select.value.some((one: unknown) => given(one) && String(one) === label);
  }
  if (select.decided) return false;
  select.decided = String(select.value) === label;
  return select.decided;
}
