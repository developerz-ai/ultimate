/**
 * One form, read twice: as the server rendered it (every control's default) and as a person left it.
 * What `navigation-draft.ts` keeps is the difference, and its proof that a form met later is the
 * same one is the first half unchanged. No storage, no page: reads and one write of a field.
 */

import { FORM_KEY_FIELD } from '@ultimat3/core/page';
import { controlsOf } from './navigation-dom';
import { NAVIGATION_DRAFT_ATTRIBUTE } from './navigation-rules';

export type Control = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
export type Typed = string | boolean | readonly string[];

/** Every named control but the buttons, in document order: a field is known by its place here. */
export const controls = (form: HTMLFormElement): Control[] =>
  ([...controlsOf(form)] as Control[]).filter(
    (el) =>
      el.name &&
      /^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName) &&
      !/^(submit|button|image|reset)$/.test(el.type),
  );

/** A person fills it in, and neither it nor its form asks for it to be forgotten. */
export const fillable = (el: Control, form: HTMLFormElement): boolean =>
  !/^(hidden|password|file)$/.test(el.type) &&
  // Ours, for a field whose `autocomplete` has to say what it is for.
  (el.getAttribute(NAVIGATION_DRAFT_ATTRIBUTE) ?? form.getAttribute(NAVIGATION_DRAFT_ATTRIBUTE)) !==
    'off' &&
  // A field's own word stands over its form's, as in the browser. Read as an attribute: a field
  // named `autocomplete` shadows the form's property.
  !/\b(off|one-time|cc-)|password/i.test(
    el.autocomplete || form.getAttribute('autocomplete') || '',
  );

const checkable = (el: Control): el is HTMLInputElement => /^(checkbox|radio)$/.test(el.type);
const menu = (el: Control): el is HTMLSelectElement => el.tagName === 'SELECT';

export const read = (el: Control): Typed =>
  checkable(el)
    ? el.checked
    : menu(el)
      ? [...el.options].filter((option) => option.selected).map((option) => option.value)
      : el.value;

/** The same, as the server rendered it. A menu that names no default shows its first option. */
export const rendered = (el: Control): Typed => {
  if (checkable(el)) return el.defaultChecked;
  if (!menu(el)) return el.defaultValue;
  const all = [...el.options];
  const named = all.filter((option) => option.defaultSelected);
  const shown = el.multiple
    ? named
    : named.length > 0
      ? named.slice(-1)
      : all.filter((option) => !option.disabled).slice(0, 1);
  return shown.map((option) => option.value);
};

export const same = (a: Typed, b: Typed): boolean => JSON.stringify(a) === JSON.stringify(b);

export const write = (el: Control, value: Typed): void => {
  if (typeof value === 'boolean') (el as HTMLInputElement).checked = value;
  else if (typeof value === 'string') el.value = value;
  else {
    for (const option of (el as HTMLSelectElement).options) {
      option.selected = value.includes(option.value);
    }
  }
  // A counter or a preview beside the field hears it, as it hears the browser's own autofill.
  el.dispatchEvent(new Event('input', { bubbles: true }));
};

/**
 * What the server rendered, in 53 bits (cyrb53): the kind, the name and the value of every control,
 * hidden ones first of all — which row this is. The values of the fields in `typed`, each by its
 * place, are left out: those are compared one by one. So is the form key's, which names one render
 * and not the form: with it, no form met later would ever be the one typed into. A digest, because a hidden field may hold a token, and a page that
 * closes has no time for an asynchronous one.
 */
export function printOf(
  form: HTMLFormElement,
  typed: readonly (readonly [at: number, ...unknown[]])[],
): number {
  const text = JSON.stringify(
    controls(form).map((el, at) => [
      el.name,
      el.type,
      el.disabled,
      (el as HTMLInputElement).readOnly,
      menu(el) ? [...el.options].map((option) => option.value) : checkable(el) && el.value,
      el.name === FORM_KEY_FIELD || typed.some(([place]) => place === at) || rendered(el),
    ]),
  );
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (let at = 0; at < text.length; at += 1) {
    a = Math.imul(a ^ text.charCodeAt(at), 2654435761);
    b = Math.imul(b ^ text.charCodeAt(at), 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return 4294967296 * (2097151 & b) + (a >>> 0);
}
