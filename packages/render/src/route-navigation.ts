/**
 * `defineRoute({ navigation })` read back: one spelling per meaning (`'prefetch'`, `'document'`,
 * `'modal'`, or a modal's object form with `prefetch: 'intent'`), and the questions every reader
 * asks of it: which mode, and prefetched or not.
 */

/**
 * How the client router treats this page (`navigation: { client }` surfaces only). Absent: swapped
 * in on a click, never fetched before one. `'prefetch'`: may also be fetched on intent — only for a
 * page whose GET does nothing but render. `'document'`: always a real document load, the route run
 * once by the browser — for a GET that records something (an open, a download, a token consumed).
 * `'modal'`: presented OVER the page a visitor came from, addressed by the hash
 * (`/runs#/runs/new`) — a create form, a confirmation; a full load of its own URL is still the
 * whole page. Never fetched before a click: a modal is often a form, and its GET may prepare one.
 * The server enforces all three before `load` (`@ultimat3/http`'s navigation gate) and names a
 * modal in its document (`NAVIGATION_PRESENTATION_META`).
 */
export type RouteNavigationMode = 'prefetch' | 'document' | 'modal';

export const ROUTE_NAVIGATION_MODES: readonly RouteNavigationMode[] = [
  'prefetch',
  'document',
  'modal',
];

/**
 * The height a modal's loading frame holds until its document arrives: a length in `rem`, from
 * `1rem` to `80rem`. A form taller than the default skeleton would otherwise make the dialog jump
 * when it lands. `rem`, never `px`: it follows the visitor's font size, as the form does.
 */
export type ModalReserve = `${number}rem`;

export const MODAL_RESERVE_MIN_REM = 1;
export const MODAL_RESERVE_MAX_REM = 80;

const REM_LENGTH = /^\d+(\.\d+)?rem$/;

/** A `reserve` the router may set as-is: a plain decimal in `rem`, inside the bound. */
export function isModalReserve(value: unknown): value is ModalReserve {
  if (typeof value !== 'string' || !REM_LENGTH.test(value)) return false;
  const rem = Number.parseFloat(value);
  return rem >= MODAL_RESERVE_MIN_REM && rem <= MODAL_RESERVE_MAX_REM;
}

/**
 * A `'modal'` whose GET only reads (a peek, a detail view), so it may be fetched on hover, focus
 * or touchstart, as `'prefetch'` pages are — the click then fills the frame from the answer
 * already held. `'intent'` is the one value: the router's own hover/focus/touchstart prefetch.
 */
export interface RouteModalPrefetch {
  readonly modal: true;
  readonly prefetch: 'intent';
}

/** What `navigation:` takes. `{ modal: true }` alone is not one: that is `'modal'`. */
export type RouteNavigationDeclaration = RouteNavigationMode | RouteModalPrefetch;

const MODAL_KEYS: ReadonlySet<string> = new Set(['modal', 'prefetch']);

/**
 * Exactly one of the spellings: a mode, or `modal: true` with `prefetch: 'intent'`.
 */
export function isRouteNavigation(value: unknown): value is RouteNavigationDeclaration {
  if (typeof value === 'string') return ROUTE_NAVIGATION_MODES.some((mode) => mode === value);
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  const said = value as Record<string, unknown>;
  return (
    keys.every((key) => MODAL_KEYS.has(key)) &&
    Object.hasOwn(said, 'modal') &&
    said['modal'] === true &&
    Object.hasOwn(said, 'prefetch') &&
    said['prefetch'] === 'intent'
  );
}

/** The mode a declaration says; the object form is a `'modal'`. */
export const navigationModeOf = (
  declared: RouteNavigationDeclaration | undefined,
): RouteNavigationMode | undefined =>
  declared === undefined || typeof declared === 'string' ? declared : 'modal';

/** Whether the server answers a prefetch of this page as a visit (`RouteNavigation.prefetch`). */
export const navigationPrefetches = (declared: RouteNavigationDeclaration | undefined): boolean =>
  declared === 'prefetch' ||
  (typeof declared === 'object' &&
    Object.hasOwn(declared, 'prefetch') &&
    declared.prefetch === 'intent');
