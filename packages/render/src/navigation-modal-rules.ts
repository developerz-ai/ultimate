/**
 * Route-presented modals, as pure rules: the hash grammar (`/runs#/runs/new` — the PATH is the page
 * on screen, the HASH is the one modal over it), whether an answer is shown as a modal, as the page,
 * or dropped back to "just the page", and what leaving a modal does to history. The controller
 * (`navigation-modal.ts`) only gathers the facts; every rule is testable without a DOM.
 */

import type { ResponseVerdict } from './navigation-rules';
import { isModalReserve, type ModalReserve } from './route-navigation';

/**
 * `<meta name="ultimate-presentation" content="modal">` — on the document of a route that declared
 * `navigation: 'modal'`. The SERVER's word that this page is presented over another: the router
 * never decides it from a link, so a redirect target and a hand-typed hash are answered alike.
 */
export const NAVIGATION_PRESENTATION_META = 'ultimate-presentation';
/** On the `<dialog>` the router opens. `@ultimat3/ui`'s `global.scss` styles it, by this name. */
export const NAVIGATION_MODAL_ATTRIBUTE = 'data-x-modal';

/**
 * `<meta name="ultimate-modals" content='{"routes":[…],"close":"…","loading":"…"}'>` — on every
 * opted-in document of a surface with a `navigation: 'modal'` route: the patterns of the routes
 * that present as a modal, so a click opens the dialog BEFORE their document arrives, the frame's
 * two words in the document's own locale, and — `"reserve":{"<pattern>":"30rem"}`, only when a
 * modal declared one — the height its loading frame holds. Still not the router's decision: the answer's
 * `NAVIGATION_PRESENTATION_META` is, and an answer that is no modal takes the frame down.
 */
export const NAVIGATION_MODALS_META = 'ultimate-modals';
/** The dialog's content region; `aria-busy="true"` on it while the modal's document is on its way. */
export const NAVIGATION_MODAL_BODY_ATTRIBUTE = 'data-x-modal-body';
/** The placeholder inside a busy body: no words, so nothing to translate; hidden from AT. */
export const NAVIGATION_MODAL_SKELETON_ATTRIBUTE = 'data-x-modal-skeleton';
/** The frame's close button — a `<form method="dialog">` button, so it closes without the router. */
export const NAVIGATION_MODAL_CLOSE_ATTRIBUTE = 'data-x-modal-close';

/** What the modals meta says. `routes`: most specific first; a `!` prefix is a page that is not. */
export interface ModalRoutes {
  readonly routes: readonly string[];
  /** The close button's accessible name. */
  readonly close: string;
  /** The busy dialog's accessible name until the modal's own heading names it. */
  readonly loading: string;
  /** Per modal pattern that declared one, its loading frame's height. Absent: none did. */
  readonly reserve?: Readonly<Record<string, ModalReserve>>;
}

/** A `reserve` map: every key one of `routes`' modal patterns, every value a valid reserve. */
const isReserveMap = (
  value: unknown,
  routes: readonly string[],
): value is Readonly<Record<string, ModalReserve>> =>
  typeof value === 'object' &&
  value !== null &&
  !Array.isArray(value) &&
  Object.entries(value).every(
    ([pattern, reserve]) =>
      !pattern.startsWith('!') && routes.includes(pattern) && isModalReserve(reserve),
  );

/** The meta's content read back, or `undefined` for anything malformed — never a throw. */
export function parseModalRoutes(content: string | null): ModalRoutes | undefined {
  if (content === null) return undefined;
  let said: unknown;
  try {
    said = JSON.parse(content);
  } catch {
    return undefined;
  }
  if (typeof said !== 'object' || said === null) return undefined;
  const { routes, close, loading, reserve } = said as Record<string, unknown>;
  if (!Array.isArray(routes) || !routes.every((r) => typeof r === 'string')) return undefined;
  if (typeof close !== 'string' || typeof loading !== 'string') return undefined;
  if (reserve === undefined) return { routes, close, loading };
  if (!isReserveMap(reserve, routes)) return undefined;
  return { routes, close, loading, reserve };
}

/** One pattern (`/runs/:id/peek`, `/docs/*rest`) against a pathname's decoded segments. */
function patternMatches(pattern: string, segments: readonly string[]): boolean {
  const parts = pattern.split('/').filter((part) => part.length > 0);
  for (const [i, part] of parts.entries()) {
    if (part.startsWith('*')) return true;
    const segment = segments[i];
    if (segment === undefined) return false;
    if (!part.startsWith(':') && part !== segment) return false;
  }
  return parts.length === segments.length;
}

/**
 * The modal pattern `url`'s path runs, or `undefined`: the FIRST pattern that matches decides, as
 * the list is most specific first — a more specific page (`!/runs/new`) beats `/runs/:id`, and
 * names no modal. A path that does not decode is no modal: the router then waits for the answer.
 */
function modalPatternOf(url: string, routes: readonly string[]): string | undefined {
  if (!URL.canParse(url)) return undefined;
  let segments: string[];
  try {
    segments = new URL(url).pathname
      .split('/')
      .filter((segment) => segment.length > 0)
      .map(decodeURIComponent);
  } catch {
    return undefined;
  }
  for (const route of routes) {
    const not = route.startsWith('!');
    if (patternMatches(not ? route.slice(1) : route, segments)) return not ? undefined : route;
  }
  return undefined;
}

/** Whether `url`'s path is a route the meta names a modal (`modalPatternOf`'s first match). */
export function declaresModal(url: string, routes: readonly string[]): boolean {
  return modalPatternOf(url, routes) !== undefined;
}

/**
 * The height the loading frame for `url` holds: the reserve of the modal pattern `url` runs, by
 * the same first match as `declaresModal` — `undefined` for a page, a shadow, or a modal that
 * declared none (the skeleton's own height then).
 */
export function reserveFor(url: string, modals: ModalRoutes): ModalReserve | undefined {
  const pattern = modalPatternOf(url, modals.routes);
  return pattern === undefined ? undefined : modals.reserve?.[pattern];
}

/**
 * The modal a hash addresses — `#/runs/new?x=1` → `/runs/new?x=1` — or `null` for every other
 * fragment (`#below`, `#`, `#//host`, one that leaves the origin). NEVER throws: a stale or
 * hand-edited hash degrades to "just the page", it is never an error.
 */
export function modalAddress(hash: string, base: string): string | null {
  // `#//host` would resolve to another origin; a backslash is a slash to the URL parser.
  if (!hash.startsWith('#/') || hash.startsWith('#//') || hash.includes('\\')) return null;
  const said = hash.slice(1);
  if (!URL.canParse(base) || !URL.canParse(said, base)) return null;
  const url = new URL(said, base);
  if (url.origin !== new URL(base).origin) return null;
  return `${url.pathname}${url.search}`;
}

/** The URL the address bar shows for `address` over the page `page`: `/runs#/runs/new`. */
export const modalLocation = (page: string, address: string): string =>
  `${page.split('#')[0] ?? page}#${address}`;

/** `/runs/new?x=1` of an absolute URL — the hash a modal at that URL is addressed by. */
export const addressOf = (url: string): string => {
  const parsed = new URL(url);
  return `${parsed.pathname}${parsed.search}`;
};

/**
 * - `modal`: shown in the dialog over the page on screen.
 * - `page`: the router's ordinary handling (a swap, a follow, a load…).
 * - `degrade`: the hash named something that is not a modal for this tab — the hash is dropped in
 *   place and the page stays, with nothing loaded, followed or shown as an error.
 */
export type Presentation = 'modal' | 'page' | 'degrade';

/** What decides a presentation, read off the answer, the tab and how the request came about. */
export interface PresentationFacts {
  /** The address came from the URL's hash (a load, Back/Forward, a typed hash), not a click. */
  readonly fromHash: boolean;
  readonly method: 'GET' | 'POST';
  readonly verdict: ResponseVerdict['kind'];
  readonly status: number;
  /** The answer carries `NAVIGATION_PRESENTATION_META` = `modal`. */
  readonly modalPage: boolean;
  /** A modal is open now. */
  readonly modalOpen: boolean;
  /** The answered URL, and the page on screen — both without a fragment. */
  readonly landed: string;
  readonly rendered: string;
  /** The answer belongs to another principal or build (`answerMovesTab`). */
  readonly movesTab: boolean;
  /** Where a form that was sent leads: a redirect after its POST. */
  readonly fromForm?: boolean;
  /** The page on screen is a modal route itself, shown whole. */
  readonly modalBeneath?: boolean;
}

/**
 * The page on screen was the form, and it is sent: nothing to stand over. A dialog there would show the
 * answer above the text it answers, at the form's address, and closing it would offer to send it again.
 */
export const leavesForm = (
  facts: Pick<PresentationFacts, 'fromForm' | 'modalBeneath' | 'modalOpen'>,
): boolean => facts.fromForm === true && facts.modalBeneath === true && !facts.modalOpen;

export function presentation(facts: PresentationFacts): Presentation {
  const modal = facts.verdict === 'swap' && facts.modalPage && !facts.movesTab;
  // From the hash, only a 2xx modal of this tab opens; anything else (a 404, a redirect, a page that
  // is not a modal, another principal) is a stale address — never followed, never loaded.
  if (facts.fromHash) {
    return modal && facts.status >= 200 && facts.status < 300 ? 'modal' : 'degrade';
  }
  if (!modal) return 'page';
  // A POST re-renders a modal only from inside one: the full page's own form stays a page.
  if (facts.method === 'POST') return facts.modalOpen ? 'modal' : 'page';
  // A link to the page on screen is that page, whatever it declared.
  return facts.landed === facts.rendered || leavesForm(facts) ? 'page' : 'modal';
}

/**
 * The history move for a modal shown: a POST answered in place re-renders it where it is (the
 * entry is the modal's already); Back/Forward and a hash move nothing; a click pushes, so Back
 * steps out of it (nesting deeper is a deeper path in the same dialog, with its own Back stop).
 */
export function modalHistory(
  method: 'GET' | 'POST',
  history: 'push' | 'replace' | 'none' | undefined,
): 'push' | 'replace' | 'none' {
  if (history === 'none') return 'none';
  return method === 'POST' ? 'replace' : (history ?? 'push');
}

/**
 * Leaving an open modal for a PAGE: the modal's entry is never left behind to reopen a spent form
 * on Back. Onto the page beneath, through an entry this router pushed: Back to it (two entries for
 * one URL read as a Back that did nothing). Anywhere else: the modal's entry is replaced.
 */
export function leaveModal(facts: {
  readonly history: 'push' | 'replace' | 'none' | undefined;
  readonly landed: string;
  readonly rendered: string;
  readonly owned: boolean;
}): 'back' | 'replace' | 'none' {
  if (facts.history === 'none') return 'none';
  return facts.landed === facts.rendered && facts.owned ? 'back' : 'replace';
}
