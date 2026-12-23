/**
 * What a person typed into a form, kept until the server took it. A refused submission lands on a
 * page rendered afresh, with an empty form; so does a session that ended (sign in, come back), an
 * error page left with Back, a page loaded again after the network failed, a modal closed by a key
 * nobody meant. The router puts the fields back: into the same form, on the same page, once.
 *
 * In `sessionStorage`, because half of those endings are a real document load. This tab's alone, and
 * bound to the member it was typed as (`ultimate-scope`): another member signing in here never reads
 * it, and a sign-out's `Clear-Site-Data` empties it. Never a password, a card number, a file, a
 * hidden field, or anything the form marks `autocomplete="off"` — the browser's own rule for what it
 * restores on Back.
 */

import { CLIENT_SCOPE_META } from '@ultimat3/core/page';
import { type Answer, metaOf } from './navigation-fetch';
import { NAVIGATION_UNSENT_ATTRIBUTE, NAVIGATION_UNSENT_META } from './navigation-rules';

/** One entry per page, so signing in between two of them drops neither. */
const KEY = 'x-draft:';

type Control = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
type Typed = string | boolean | readonly string[];

interface Draft {
  /** Who it was typed as; `''` for nobody signed in. */
  readonly scope: string;
  /** The form's `id` and the action it posts to. */
  readonly form: string;
  /** The form's hidden fields: which row's form this is, on a page with one per row. */
  readonly hidden: string;
  readonly fields: readonly (readonly [name: string, value: Typed])[];
}

/** Positional, as `Interception` is: a property name survives minification. */
export type Drafts = readonly [
  /** `form`, on the page at `url`, is being sent. */
  keep: (form: HTMLFormElement, url: string) => void,
  /** The server's answer to it: what it took is dropped, what it refused waits for its form. */
  answered: (answer: Answer) => void,
  /** The page at `url` is on screen: its form gets the text back, and the focus. */
  restore: (url: string) => void,
  /** No answer came: the form says so beside what it holds. `false`: the document has no words for it. */
  unsent: () => boolean,
  /** What is on screen in `root`, the page at `url`, is going, unsent: a half-written form is kept. */
  hold: (root: Element, url: string) => void,
];

const pathOf = (url: string): string => new URL(url, 'http://x.invalid').pathname;

/** The controls of `form` a person fills in, in document order. */
const controls = (form: HTMLFormElement): Control[] =>
  ([...form.elements] as Control[]).filter(
    (el) =>
      el.name &&
      /^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName) &&
      !/^(hidden|password|file|submit|button|reset)$/.test(el.type) &&
      !/\b(off|one-time|cc-)|password/.test(el.autocomplete),
  );

const checkable = (el: Control): el is HTMLInputElement => /^(checkbox|radio)$/.test(el.type);

const read = (el: Control): Typed =>
  checkable(el)
    ? el.checked
    : el.type === 'select-multiple'
      ? [...(el as HTMLSelectElement).selectedOptions].map((option) => option.value)
      : el.value;

const write = (el: Control, value: Typed): void => {
  if (typeof value === 'boolean') (el as HTMLInputElement).checked = value;
  else if (typeof value === 'string') {
    const had = el.value;
    el.value = value;
    // An option the new page no longer offers would leave the box blank.
    if (el.value !== value) el.value = had;
  } else {
    for (const option of (el as HTMLSelectElement).options) {
      option.selected = value.includes(option.value);
    }
  }
  // A counter or a preview beside the field hears it, as it hears the browser's own autofill.
  el.dispatchEvent(new Event('input', { bubbles: true }));
};

/** Not as the server rendered it. A menu that names no default shows its first option. */
const touched = (el: Control): boolean =>
  checkable(el)
    ? el.checked !== el.defaultChecked
    : el.tagName === 'SELECT'
      ? [...(el as HTMLSelectElement).options].some(({ selected, defaultSelected }, at) =>
          defaultSelected ? !selected : selected && at > 0,
        )
      : el.value !== (el as HTMLTextAreaElement).defaultValue;

const hiddenOf = (form: HTMLFormElement): string =>
  JSON.stringify(
    ([...form.elements] as HTMLInputElement[])
      .filter((el) => el.type === 'hidden')
      .map((el) => [el.name, el.value]),
  );

export function drafts(win: Window): Drafts {
  const doc = win.document;
  /**
   * Read as attributes: a field named `id` or `action` shadows the form's own property. An action
   * that is the page itself is `''`: its query (`?x_answer=`) moves with every answer.
   */
  const nameOf = (form: HTMLFormElement, at: string): string => {
    const to = URL.parse(form.getAttribute('action') ?? '', doc.baseURI);
    return `${form.getAttribute('id') ?? ''} ${to?.pathname === at ? '' : to?.href}`;
  };
  /** The form in flight, the page it is on, and whether it holds anything a person typed. */
  let sending: { form: HTMLFormElement; at: string; held: boolean } | undefined;

  /** `null` drops it. A browser that denies storage (a private window) only loses the text. */
  const store = (key: string, value: string | null): void => {
    try {
      if (value === null) win.sessionStorage.removeItem(key);
      else win.sessionStorage.setItem(key, value);
    } catch {
      // Denied or full: the submission itself is untouched.
    }
  };
  const stored = (key: string): Draft | null => {
    try {
      return JSON.parse(win.sessionStorage.getItem(key) ?? 'null') as Draft | null;
    } catch {
      return null;
    }
  };
  const save = (form: HTMLFormElement, at: string, held: readonly Control[]): void => {
    const draft: Draft = {
      scope: who(),
      form: nameOf(form, at),
      hidden: hiddenOf(form),
      fields: held.map((el) => [el.name, read(el)]),
    };
    store(KEY + at, JSON.stringify(draft));
  };
  /** Every page's entry, for the page of somebody else to drop. */
  const keys = (): string[] => {
    try {
      return Object.keys(win.sessionStorage).filter((key) => key.startsWith(KEY));
    } catch {
      return [];
    }
  };
  /** Whose document this is: `''` for a page rendered for nobody, or for anyone. */
  const who = (): string => metaOf(doc, CLIENT_SCOPE_META) ?? '';
  const quiet = (form: HTMLFormElement): void =>
    form.querySelector(`[${NAVIGATION_UNSENT_ATTRIBUTE}]`)?.remove();

  return [
    (form, url) => {
      const at = pathOf(url);
      const all = controls(form);
      sending = { form, at, held: all.length > 0 };
      quiet(form);
      if (sending.held) save(form, at, all);
    },
    ({ status, refused, location }) => {
      if (sending?.held !== true) return;
      const { at } = sending;
      // A redirect whose `next=` names the form's own page is the sign-in wall: come back here.
      const next = location === null ? null : new URL(location).searchParams.get('next');
      const back = next !== null && pathOf(next) === at;
      if (status < 400 && !refused && !back) store(KEY + at, null);
    },
    (url) => {
      const at = pathOf(url);
      const scope = who();
      // Typed before signing in, it is still this person's.
      const mine = (draft: Draft | null): draft is Draft =>
        draft !== null && (draft.scope === '' || draft.scope === scope);
      // A page rendered for nobody — the offline fallback, the sign-in wall — says nothing about
      // who is here; a member's page says that the texts of a member before them go.
      if (scope !== '') for (const key of keys()) if (!mine(stored(key))) store(key, null);
      const draft = stored(KEY + at);
      if (!mine(draft)) return;
      const same = [...doc.querySelectorAll('form')].filter(
        (one) => nameOf(one, at) === draft.form,
      );
      const form = same.length > 1 ? same.find((one) => hiddenOf(one) === draft.hidden) : same[0];
      if (form === undefined) return;
      store(KEY + at, null);
      const typed = [...draft.fields];
      let first: Element | undefined;
      for (const el of controls(form)) {
        const index = typed.findIndex(([name]) => name === el.name);
        const [field] = index === -1 ? [] : typed.splice(index, 1);
        if (field === undefined) continue;
        first ??= el;
        write(el, field[1]);
      }
      // Where the page says what was wrong, else where the text is: never the top of the page.
      const land = form.querySelector('[aria-invalid="true"]') ?? first;
      (land as HTMLElement | undefined)?.focus();
    },
    () => {
      const words = metaOf(doc, NAVIGATION_UNSENT_META);
      const form = sending?.form;
      if (words === null || form?.isConnected !== true) return false;
      const line = doc.createElement('p');
      line.setAttribute('role', 'alert');
      line.setAttribute(NAVIGATION_UNSENT_ATTRIBUTE, '');
      line.textContent = words;
      // Last, beside the button that was pressed.
      form.append(line);
      line.scrollIntoView({ block: 'nearest' });
      return true;
    },
    (root, url) => {
      for (const form of root.querySelectorAll('form')) {
        // One being sent is kept already, until its answer; an island saves its own as it likes.
        if (form.getAttribute('aria-busy') === 'true' || form.closest('[data-x-island]')) continue;
        const all = controls(form);
        // By name: a box of a group means nothing without the others. A field nobody touched is
        // left out: opened again, it shows what the server says by then.
        const names = new Set(all.filter(touched).map((el) => el.name));
        if (names.size === 0) continue;
        save(
          form,
          pathOf(url),
          all.filter((el) => names.has(el.name)),
        );
        return;
      }
    },
  ];
}
