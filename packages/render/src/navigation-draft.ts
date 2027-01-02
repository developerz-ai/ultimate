/**
 * What a person typed into a form, kept until the server took it. A refused submission lands on a
 * page rendered afresh, with an empty form; so does a session that ended (sign in, come back), an
 * error page left with Back, a page loaded again after the network failed, a modal closed by a key
 * nobody meant. The router puts the text back: into the same form, on the same page, once.
 *
 * Text lost is a nuisance; text in the wrong row is damage. So a draft goes back only where all of
 * it holds — the same member, the same address, and one form there that the server renders exactly
 * as the one typed into (`printOf`) — and is dropped where the form is there and any of it does not.
 *
 * In `sessionStorage`, because half of those endings are a real document load; a sign-out's
 * `Clear-Site-Data` empties it. Never a password, a file, a hidden field, or anything `autocomplete`
 * marks as a card's (`cc-*`), a one-time code or `off`, field or form — the browser's own rule for
 * what it restores on Back — nor what `data-x-draft="off"` marks. A card number in a field that does not
 * say so is text like any other.
 */

import { ACTION_ANSWER_PARAM, CLIENT_SCOPE_META } from '@ultimat3/core/page';
import {
  controls,
  fillable,
  printOf,
  read,
  rendered,
  same,
  type Typed,
  write,
} from './navigation-draft-form';
import { type Answer, metaOf } from './navigation-fetch';
import { NAVIGATION_UNSENT_ATTRIBUTE, NAVIGATION_UNSENT_META } from './navigation-rules';

/** One entry per address, query included: `/edit?id=1` is not `/edit?id=2`. */
const KEY = 'x-draft:';

interface Draft {
  /** Who it was typed as (`ultimate-scope`); `''` for nobody signed in. */
  readonly scope: string;
  /** The form's `id` and the address it posts to. */
  readonly form: string;
  /** `printOf` the form, without the values of `fields`. */
  readonly print: number;
  /** Touched fields only: its place, what was typed, and what the server had there. */
  readonly fields: readonly (readonly [at: number, typed: Typed, was: Typed])[];
}

/** Positional, as `Interception` is: a property name survives minification. None of them throws. */
export type Drafts = readonly [
  /** `form`, on the page at `url`, is being sent. */
  keep: (form: HTMLFormElement, url: string) => void,
  /** The server's answer to it: what it took is dropped, what it refused waits for its form. */
  answered: (answer: Pick<Answer, 'status' | 'refused'>) => void,
  /** The page at `url` is on screen: its form gets the text back, and the focus. */
  restore: (url: string) => void,
  /** No answer came: the form says so beside what it holds. `true` once it does. */
  unsent: () => boolean | undefined,
  /** What is on screen in `root`, the page at `url`, is going, unsent: a half-written form is kept. */
  hold: (root: Element, url: string) => void,
];

/**
 * Remembering is a kindness: a form it cannot read, or a browser older than a call it makes, costs
 * the text and nothing else. The submit it hangs on, the page it runs over and the modal it leaves
 * with all go on.
 */
const spared =
  <A extends readonly unknown[], R>(run: (...args: A) => R) =>
  (...args: A): R | undefined => {
    try {
      return run(...args);
    } catch {
      return undefined;
    }
  };

export function drafts(win: Window): Drafts {
  const doc = win.document;
  /** Without the fragment, and without the id every answer adds (`@ultimat3/action`'s). */
  const bare = (url: string, base = win.location.href): string => {
    const at = new URL(url, base);
    at.searchParams.delete(ACTION_ANSWER_PARAM);
    at.hash = '';
    return at.href;
  };
  /** Read as attributes: a field named `id` or `action` shadows the form's own property. */
  const nameOf = (form: HTMLFormElement): string => {
    const action = form.getAttribute('action') ?? '';
    const known = URL.canParse(action, doc.baseURI);
    return `${form.getAttribute('id') ?? ''} ${known ? bare(action, doc.baseURI) : action}`;
  };
  /** The form in flight, its page's key, and whether anything of it was kept. */
  let sending: { form: HTMLFormElement; key: string; held?: boolean } | undefined;

  const drop = (key: string): void => win.sessionStorage.removeItem(key);
  /** Something else under the key, or nothing: no draft. */
  const stored = (key: string): Draft | null => {
    try {
      return JSON.parse(win.sessionStorage.getItem(key) ?? 'null') as Draft | null;
    } catch {
      return null;
    }
  };
  /** Whose document this is: `''` for nobody's, `null` for one that cannot say (any cache's). */
  const who = (): string | null => metaOf(doc, CLIENT_SCOPE_META);

  const named = (draft: Draft): HTMLFormElement[] =>
    [...doc.querySelectorAll('form')].filter((one) => nameOf(one) === draft.form);

  /** The server renders `form` as the one typed into: each field typed over holds what it held. */
  const proven = (form: HTMLFormElement, draft: Draft): boolean => {
    const all = controls(form);
    return (
      printOf(form, draft.fields) === draft.print &&
      draft.fields.every(([at, typed, was]) => {
        const el = all[at];
        if (el === undefined || !fillable(el, form)) return false;
        // Or already what was typed: the page put it back itself (`native.echo`).
        return same(rendered(el), was) || same(rendered(el), typed);
      })
    );
  };

  /** Keeps what a person typed into `form`; `false` when there is nothing that could go back. */
  const save = (form: HTMLFormElement, key: string): boolean => {
    // The last word on this form: an older text of it never comes back after a newer one.
    if (stored(key)?.form === nameOf(form)) drop(key);
    const scope = who();
    const fields = controls(form).flatMap((el, at) =>
      fillable(el, form) && !same(read(el), rendered(el))
        ? [[at, read(el), rendered(el)] as const]
        : [],
    );
    // An island's own form is the island's to fill: the server never rendered what it shows.
    if (scope === null || fields.length === 0 || form.closest('[data-x-island]')) return false;
    const draft: Draft = { scope, form: nameOf(form), print: printOf(form, fields), fields };
    // Two forms nothing tells apart: whose text it was could not be said later.
    if (named(draft).filter((one) => proven(one, draft)).length !== 1) return false;
    win.sessionStorage.setItem(key, JSON.stringify(draft));
    return true;
  };

  const unsentLine = (form: Element): Element | null =>
    form.querySelector(`[${NAVIGATION_UNSENT_ATTRIBUTE}]`);

  return [
    spared((form, url) => {
      const key = KEY + bare(url);
      // Recorded first: a form `save` cannot read is still the one `unsent` speaks for.
      sending = { form, key };
      unsentLine(form)?.remove();
      sending.held = save(form, key);
    }),
    spared(({ status, refused }) => {
      if (sending?.held && status < 400 && !refused) drop(sending.key);
    }),
    spared((url) => {
      const scope = who();
      if (scope === null) return;
      // A member's page says that the texts of anybody before them go. One for nobody — the sign-in
      // wall, mostly — does not: the member who meets it is on the way back.
      if (scope !== '') {
        for (const key of Object.keys(win.sessionStorage)) {
          if (key.startsWith(KEY) && stored(key)?.scope !== scope) drop(key);
        }
      }
      const key = KEY + bare(url);
      const draft = stored(key);
      if (draft?.scope !== scope) return;
      const forms = named(draft);
      // Not a page with the form at all (offline, an error): it waits for one.
      if (forms.length === 0) return;
      drop(key);
      const [form, twin] = forms.filter((one) => proven(one, draft));
      if (form === undefined || twin !== undefined) return;
      const all = controls(form);
      for (const [at, typed] of draft.fields) {
        const el = all[at];
        if (el !== undefined) write(el, typed);
      }
      // Where the page says what was wrong, else where the text is: never the top of the page.
      const land = form.querySelector<HTMLElement>('[aria-invalid="true"]');
      (land ?? all[draft.fields[0]?.[0] ?? 0])?.focus();
    }),
    spared(() => {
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
    }),
    spared((root, url) => {
      const key = KEY + bare(url);
      const kept = stored(key)?.form;
      const forms = [...root.querySelectorAll('form')];
      const busy = (form: Element): boolean => form.getAttribute('aria-busy') === 'true';
      // Text being sent is kept already, until its answer, and an address keeps one form's.
      if (forms.some((form) => busy(form) && nameOf(form) === kept)) return;
      for (const form of forms) if (!busy(form) && save(form, key)) return;
    }),
  ];
}
