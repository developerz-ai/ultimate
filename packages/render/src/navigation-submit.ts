/**
 * One submission is one write. While a form's POST is on its way, a second submit of THAT form — a
 * double click, a repeated Enter, its other button — is refused, never sent: the first is at the
 * server already, and aborting it here took nothing back. The form says so (`aria-busy`, each
 * submit button `aria-disabled`; `disabled` would drop the focus) until its answer is in.
 */

import { NAVIGATION_TIMEOUT_MS } from './navigation-deadline';
import { controlsOf } from './navigation-dom';

/**
 * Positional, as `Interception` is: a property name survives minification.
 *
 * `take` answers `false` when a submission of this form is in flight, else marks it. `free` ends it.
 * `lend` is for a submission the BROWSER now navigates for: nothing tells this page how that ends,
 * so the form comes back when the page does (bfcache), when the navigation is stopped or turns out
 * to be a file (`navigateerror`), and at the router's own deadline whatever happened.
 */
export type Submissions = readonly [
  take: (form: HTMLFormElement) => boolean,
  free: (form: HTMLFormElement) => void,
  lend: (form: HTMLFormElement) => void,
  stop: () => void,
];

export function submissions(win: Window): Submissions {
  /** Per busy form: what undoes its marks, and the deadline of one lent to the browser. */
  const busy = new Map<HTMLFormElement, { undo: () => void; timer?: number }>();

  const take = (form: HTMLFormElement): boolean => {
    if (busy.has(form)) return false;
    const marked: [Element, string][] = [];
    const mark = (el: Element, name: string): void => {
      // An app's own `aria-disabled` is not this module's to take off again.
      if (el.getAttribute(name) === 'true') return;
      el.setAttribute(name, 'true');
      marked.push([el, name]);
    };
    mark(form, 'aria-busy');
    for (const el of controlsOf(form)) {
      if ((el as HTMLButtonElement).type === 'submit') mark(el, 'aria-disabled');
    }
    busy.set(form, {
      undo: () => {
        for (const [el, name] of marked) el.removeAttribute(name);
      },
    });
    return true;
  };

  const free = (form: HTMLFormElement): void => {
    const held = busy.get(form);
    win.clearTimeout(held?.timer);
    held?.undo();
    busy.delete(form);
  };

  const lend = (form: HTMLFormElement): void => {
    const held = busy.get(form);
    if (held !== undefined) held.timer = win.setTimeout(() => free(form), NAVIGATION_TIMEOUT_MS);
  };

  /** The browser gave the tab back: every form lent to it is the visitor's again. */
  const back = (): void => {
    for (const [form, { timer }] of busy) if (timer !== undefined) free(form);
  };
  // Absent in a browser without the Navigation API, where the deadline is what is left.
  const { navigation } = win as { navigation?: EventTarget };
  win.addEventListener('pageshow', back);
  navigation?.addEventListener('navigateerror', back);

  return [
    take,
    free,
    lend,
    () => {
      win.removeEventListener('pageshow', back);
      navigation?.removeEventListener('navigateerror', back);
      for (const form of busy.keys()) free(form);
    },
  ];
}
