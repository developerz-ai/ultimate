/**
 * What makes a `refresh()` a refresh: the same page for the same visitor. Its swap runs without a
 * view transition, leaves focus on the control the visitor was in and announces nothing; a
 * navigation already in flight is never cancelled for it. `navigation.ts` asks these at each step.
 */

import { type FocusMark, focusMain, markFocus, restoreFocus, transition } from './navigation-dom';

/**
 * One `refresh()` in flight: `held` is asked again at the swap — the visitor may have started
 * typing or opened a dialog while the page was fetched — and `settled` is what `refresh()` answers:
 * `true` once it landed, `'failed'` when no page came back, `false` when it was skipped.
 */
export interface RefreshRun {
  readonly held: (() => boolean) | undefined;
  settled: boolean | 'failed';
}

/** Held across a refresh's swap: where focus was. `undefined` for an ordinary navigation. */
export type RefreshHold = { readonly mark: FocusMark | null; readonly run: RefreshRun } | undefined;

/**
 * Taken at the swap, while the focused control is still in the document. `null`: the refresh is
 * held NOW, so nothing is swapped and `refresh()` answers `false` for its caller to owe it again.
 * One a redirect `moved` lands as an ordinary navigation does: another page is a new place.
 */
export function holdFor(
  doc: Document,
  run: RefreshRun | undefined,
  moved: boolean,
): RefreshHold | null {
  if (run === undefined) return undefined;
  if (run.held?.() === true) return null;
  if (!moved) return { mark: markFocus(doc), run };
  run.settled = true;
  return undefined;
}

/**
 * Whether this navigation is skipped: a refresh while another navigation is in flight. That one
 * fetches fresh anyway, and aborting it is how a visitor's click was lost.
 */
export function refreshYields(refresh: RefreshRun | undefined, inflight: unknown): boolean {
  return refresh !== undefined && inflight !== undefined;
}

/**
 * Whether the page says it is loading (`data-x-navigating`). Not for a refresh that yields to the
 * visitor: nobody waits for it. `scheduleRefresh` reads that mark as a visitor's navigation, so
 * with its own on the page it refused every answer slower than the mark, and asked again (#1997).
 */
export function showsProgress(refresh: RefreshRun | undefined): boolean {
  return refresh?.held === undefined;
}

/** The swap: a view transition for a new place, a plain call for the same page. */
export function swapIn(
  win: Window,
  hold: RefreshHold,
  apply: () => void,
  track: Parameters<typeof transition>[2],
): Promise<void> {
  if (hold === undefined) return transition(win, apply, track);
  apply();
  return Promise.resolve();
}

/**
 * A failure that says nothing of the page: too many requests, or a 5xx, which is also how an offline
 * service worker answers. A 404 is the page's own answer: what was on screen is gone.
 */
const refusedForNow = (status: number): boolean => status === 429 || status >= 500;

/**
 * Whether a navigation whose answer never came (the network, `NAVIGATION_TIMEOUT_MS`: no `status`) or
 * was refused for now (`refusedForNow`) ends here, quietly: a refresh does.
 * Reloading a page under a reader is what a refresh exists to prevent, and the page on screen is
 * still the visitor's. `scheduleRefresh()` asks again later (`RETRY_MS`).
 */
export function refreshFailsQuietly(run: RefreshRun | undefined, status?: number): boolean {
  if (run === undefined || (status !== undefined && !refusedForNow(status))) return false;
  run.settled = 'failed';
  return true;
}

/**
 * After the scripts ran, so an island's mounted control is there to take focus back. A new place:
 * `<main>` and the title read out. A refresh: the marked control, and the announcer untouched.
 */
export function landFocus(doc: Document, live: HTMLElement, hold: RefreshHold): void {
  if (hold !== undefined) {
    restoreFocus(doc, hold.mark);
    hold.run.settled = true;
    return;
  }
  focusMain(doc);
  live.textContent = doc.title;
}
