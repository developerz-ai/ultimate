/**
 * The client router: soft navigation over server-rendered documents. A same-surface link or form
 * fetches the next document the server renders anyway (its own mode, its own policy, its own cache
 * headers) and swaps it in, so the tab keeps its islands, its socket and its state between pages.
 *
 * NOT a render mode — every page is still rendered by its route; without this script, or with
 * `data-x-reload`, the same markup is an ordinary full-page web app.
 *
 * One rule over every branch: NOTHING THE ROUTER SENT IS SENT AGAIN. The server answers a request
 * a route may not take before running it (`@ultimat3/http`'s navigation gate), hands a redirect
 * over instead of letting `fetch` follow it, and a POST is never re-submitted — after a failed
 * one, only the server knows what landed.
 *
 * Loaded as one deferred classic script (`@ultimat3/cli` builds it to
 * `/_x/assets/navigation/<hash>.js`) on documents whose surface opted in (`navigation: { client:
 * [...] }` in `app.config.ts`).
 */

import { navigationCache } from './navigation-cache';
import type { NavigateOptions, NavigationRouter } from './navigation-contract';
import { withinDeadline } from './navigation-deadline';
import { announcer, handOver, isAttachment } from './navigation-dom';
import { drafts } from './navigation-draft';
import {
  type Answer,
  fetchDocument,
  heldOrFetched,
  metaOf,
  responseFactsOf,
} from './navigation-fetch';
import {
  lateFragment,
  loadForReal,
  recordEntry,
  scrollAfter,
  withoutFragment,
} from './navigation-history';
import { interceptNavigation } from './navigation-intercept';
import { modalController } from './navigation-modal';
import { addressOf, modalAddress, modalHistory } from './navigation-modal-rules';
import { pressTracker } from './navigation-press';
import {
  holdFor,
  landFocus,
  type RefreshRun,
  refreshFailsQuietly,
  refreshYields,
  showsProgress,
  swapIn,
} from './navigation-refresh';
import {
  answerMovesTab,
  NAVIGATE_EVENT,
  NAVIGATED_EVENT,
  NAVIGATING_ATTRIBUTE,
  NAVIGATION_ERROR_EVENT,
  NAVIGATION_MAX_HOPS,
  NAVIGATION_META,
  NAVIGATION_PROGRESS_DELAY_MS,
  responseVerdict,
} from './navigation-rules';
import { scrollKeeper } from './navigation-scroll';
import { drain, fillHoles, type PageRest } from './navigation-stream';
import {
  documentHead,
  loadStylesheets,
  missingStylesheets,
  notePersisted,
  runScripts,
  swapDocument,
} from './navigation-swap';
import { tabSync } from './navigation-tabs';

export type { NavigateOptions, NavigationRouter } from './navigation-contract';

interface RouterWindow extends Window {
  __xNavigation?: NavigationRouter;
}

/**
 * Starts the router on a document that opted in, once per tab; `undefined` on one that did not —
 * a page without `ultimate-navigation` is never intercepted, whatever script it loaded.
 */
export function startNavigation(win: RouterWindow = window): NavigationRouter | undefined {
  const doc = win.document;
  if (win.__xNavigation !== undefined) return win.__xNavigation;
  if (metaOf(doc, NAVIGATION_META) === null || !('DOMParser' in win)) return undefined;

  const cache = navigationCache<Answer>();
  const ran = new Set(
    [...doc.querySelectorAll('script[src]')].map(
      (s) => new URL(s.getAttribute('src') ?? '', doc.baseURI).href,
    ),
  );
  let rendered = withoutFragment(win.location.href);
  /** Where `rendered` stands: a refused POST's page is its action's, at its form's address. */
  let place = rendered;
  /** The URL a navigation in flight is fetching: a prefetch never asks for it a second time. */
  let navigatingTo: string | undefined;
  const press = pressTracker(doc);
  let untrusted = false;
  let backing = false; // a Back this router started is traversing: the URL is still the one left
  let left = false; // the browser is loading a document over this one (`abandon`)
  const [keep, answered, restore, unsent, hold] = drafts(win);
  let inflight: AbortController | undefined;
  /** The GET visit no page of is on screen yet, a refresh aside: given up when the tab leaves this page. */
  let coming: AbortController | undefined;
  /** The visit whose page is on screen, its holes still its own: aborted by the next swap and `abandon`. */
  let filling: AbortController | undefined;
  /** The visit that filled the modal last: the same address, closed and opened again, is another one's. */
  let presented: AbortController | undefined;
  /** What `recover` holds while a newer navigation is on its way. */
  let recoverOnSettle: (() => void) | undefined;
  const live = announcer(doc);
  const owned = documentHead(doc);
  notePersisted(doc);
  const tabs = tabSync(win, cache, () => coming?.abort());
  const forget = tabs.forget;
  const scroll = scrollKeeper(win, () => rendered);
  // Closing a frame before its answer arrived abandons the request it waits on.
  const modal = modalController(
    win,
    () => rendered,
    ran,
    owned,
    live,
    () => inflight?.abort(),
    (root, address) => hold(root, new URL(address, rendered).href),
  );

  const request = (url: string, purpose: 'soft' | 'refresh' | 'prefetch', init?: RequestInit) =>
    fetchDocument(win, doc, url, purpose, init);

  const prefetch = (url: string): void => {
    const key = withoutFragment(url);
    if (untrusted || key === rendered || key === navigatingTo || cache.get(url) !== undefined) {
      return;
    }
    // Cached whatever it answers: an empty `204` (the route did not opt in) is remembered too, so
    // a second hover does not ask again. Only a reusable page ever answers a click (`reusable`).
    cache.set(url, request(url, 'prefetch'));
  };

  /**
   * The tab is about to be the browser's: the page on screen stops reading its holes, a held recovery
   * is dropped. Either would load the page being left over the load the browser has not committed yet.
   */
  const abandon = (): void => {
    left = true;
    recoverOnSettle = undefined;
    filling?.abort();
  };

  // Back/Forward put `url` in the address bar already: `assign` of it would only scroll (loadForReal).
  // The visit in flight goes too: a POST whose `ultimate:navigated` listener started this never fills.
  const loadInstead = (url: string): void => {
    inflight?.abort();
    abandon();
    loadForReal(win, url);
  };

  /**
   * Cancelable. Nothing is re-sent: unanswered, the form says so where it stands (`unsent`) — a load
   * then is the browser's own error page — and otherwise the page the visitor is on is asked for.
   */
  const failed = (url: string, method: string, reason: string, answer = true): void => {
    const detail = { url, method, reason };
    const event = new CustomEvent(NAVIGATION_ERROR_EVENT, { detail, cancelable: true });
    if (!doc.dispatchEvent(event) || (!answer && unsent())) return;
    abandon();
    // Under a modal the URL differs only by its hash, which `assign` merely scrolls to: reloaded,
    // the page and its modal are both asked for again (the entry is the router's own GET).
    if (modal.address === undefined) loadForReal(win, win.location.href);
    else win.location.reload();
  };

  /** Bounded by `NAVIGATION_TIMEOUT_MS`: a hung answer never holds `inflight` for good. */
  const answerFor = (url: string, options: NavigateOptions, mine: AbortSignal) =>
    withinDeadline(win, mine, (signal) => {
      const method = options.method ?? 'GET';
      if (method === 'POST') {
        // Before AND once it settles, landed or not: a guess sent while the write was in flight
        // may have rendered the old state, and a write that failed here may still have committed.
        forget();
        const body = options.body === undefined ? {} : { body: options.body };
        return request(url, 'soft', { method, ...body, signal }).finally(forget);
      }
      const purpose = options.refresh === undefined ? 'soft' : 'refresh';
      return heldOrFetched(cache, url, () => request(url, purpose, { signal }));
    });

  const navigate = async (url: string, options: NavigateOptions = {}): Promise<void> => {
    // The redirect chain's only exit is `hops >= NAVIGATION_MAX_HOPS`, which `NaN` never meets. Only
    // this router counts them, so a non-count is a broken caller, not input: it fails CLOSED as an
    // exhausted chain, one request and then a load, and no page ships the error renderer (~2 KB).
    const asked = options.hops ?? 0;
    const hops = Number.isSafeInteger(asked) && asked >= 0 ? asked : NAVIGATION_MAX_HOPS;
    const method = options.method ?? 'GET';
    const { refresh, takesPage } = options;
    // An answer for another principal or build was shown in place (`answerMovesTab`): only real loads.
    if (untrusted && method === 'GET') {
      if (options.fromHash === true) modal.clear();
      else loadInstead(url);
      return;
    }
    if (hops === 0 && refreshYields(refresh, inflight)) return;
    const detail = { url, method };
    if (!doc.dispatchEvent(new CustomEvent(NAVIGATE_EVENT, { detail, cancelable: true }))) return;
    // Not one whose page is on screen, its scripts still loading: this visit may stay (a 204, a modal).
    if (inflight !== filling) inflight?.abort();
    left = false;
    const mine = new AbortController();
    inflight = mine;
    coming = method === 'GET' && refresh === undefined ? mine : undefined;
    modal.release();
    cancelIntent();
    navigatingTo = withoutFragment(url);
    // A route the document names a modal opens NOW, in the click's own task; the answer fills it.
    if (method === 'GET' && navigatingTo !== rendered && !takesPage) modal.loading(url);
    if (options.history !== 'none') scroll.save();
    const mark = (): void => doc.documentElement.setAttribute(NAVIGATING_ATTRIBUTE, '');
    const progress = showsProgress(refresh)
      ? win.setTimeout(mark, NAVIGATION_PROGRESS_DELAY_MS)
      : undefined;
    /** A streamed answer's rest no page took: cancelled on the way out, so its request ends. */
    let unread: PageRest | null = null;
    /** Whether this visit is still the visitor's: until it shows something, the visit; then, that. */
    let onScreen = (): boolean => !mine.signal.aborted;
    try {
      let answer: Answer;
      try {
        answer = await answerFor(url, options, mine.signal);
      } catch {
        if (mine.signal.aborted || refreshFailsQuietly(refresh)) return;
        // A GET that never arrived is the browser's to try; a POST that failed is never re-sent.
        if (method === 'GET') loadInstead(url);
        else failed(url, method, 'the request failed on the network', false);
        return;
      }
      unread = answer.rest;
      if (mine.signal.aborted) return;
      if (refreshFailsQuietly(refresh, answer.status)) return;
      if (method === 'POST') answered(answer);
      const next =
        answer.html === null ? null : new DOMParser().parseFromString(answer.html, 'text/html');
      const facts = responseFactsOf(doc, next, answer, { method, requested: url, hops });
      const verdict = responseVerdict(facts);
      const landed = `${withoutFragment(url)}${new URL(url).hash}`;
      const arrived = (at: string): void => {
        if (refresh !== undefined) refresh.settled = true;
        if (!onScreen()) return;
        restore(at);
        doc.dispatchEvent(new CustomEvent(NAVIGATED_EVENT, { detail: { url: landed } }));
      };
      const shown = modal.presentationOf(next, landed, {
        fromHash: options.fromHash === true,
        takesPage,
        method,
        verdict: verdict.kind,
        status: answer.status,
        movesTab: answerMovesTab(facts),
      });
      if (shown === 'degrade') {
        modal.release();
        modal.clear();
        return;
      }
      switch (verdict.kind) {
        case 'stay':
          return;
        case 'failed':
          failed(url, method, verdict.reason);
          return;
        case 'load':
          // A principal change the router saw, or one the server may have signalled by handing
          // over the very URL it was asked for (it cannot say which): every tab forgets.
          if (verdict.reason === 'another principal' || verdict.url === url) forget();
          loadInstead(verdict.url);
          return;
        case 'follow':
          await navigate(verdict.url, {
            // Out of a modal, a redirect's target takes the modal's entry: Back never reopens it.
            history: options.history === 'none' || modal.address !== undefined ? 'replace' : 'push',
            hops: hops + 1,
            takesPage: takesPage || (method === 'POST' && modal.whole()),
            refresh,
          });
          return;
        case 'hand-over':
          // A download leaves the page on screen, still filling; anything else is shown by the
          // browser in its place.
          if (!isAttachment(answer.disposition)) abandon();
          if (answer.body !== null) handOver(win, answer.body, answer.disposition);
          return;
        default:
          break;
      }
      if (next === null) return;
      // A refused POST stands at the page of its form.
      const address = answer.status < 400 ? landed : (options.page ?? landed);
      // A page answered while a modal is open: the modal goes, and so does its history entry.
      const leave = shown === 'page' ? modal.leaveFor(options.history, landed) : undefined;
      const history = leave === undefined ? options.history : leave === 'back' ? 'none' : leave;
      try {
        const missing = missingStylesheets(doc, next);
        const sheetsLoaded = await loadStylesheets(doc, missing, owned, mine.signal);
        if (mine.signal.aborted) return;
        // Without a sheet (a rolling deploy's other replica) the page would be unstyled: a GET is the
        // browser's to load, a refresh ends quietly, a POST swaps and keeps the sheets the tab has.
        if (!sheetsLoaded) {
          if (refreshFailsQuietly(refresh)) return;
          if (method === 'GET') return loadInstead(url);
        }
        let whole = next;
        // A modal is shown whole: its holes are read to the end first.
        if (shown === 'modal' && unread !== null) {
          const rest = await drain(unread);
          if (mine.signal.aborted) return;
          whole = new DOMParser().parseFromString(`${answer.html ?? ''}${rest}`, 'text/html');
        }
        const hold = holdFor(doc, refresh, hops > 0);
        if (hold === null) return;
        if (shown === 'modal') {
          presented = mine;
          coming = undefined;
          onScreen = () => presented === mine && modal.address !== undefined;
          await modal.present(whole, addressOf(address), landed, modalHistory(method, history));
          arrived(address);
          return;
        }
        if (leave === 'back') {
          backing = true;
          win.history.back();
        }
        modal.release();
        modal.dismiss();
        let swapped: ReturnType<typeof swapDocument> | undefined;
        let scrolled: (() => boolean) | undefined;
        await swapIn(
          win,
          hold,
          () => {
            // While a view transition waited, a newer navigation started, or the visitor began to type.
            if (mine.signal.aborted || refresh?.held?.() === true) return;
            // The page leaving stops reading its holes: nothing of it lands in this one.
            filling?.abort();
            filling = mine;
            coming = undefined;
            swapped = swapDocument(doc, next, owned, sheetsLoaded);
            // Emptied here and filled after the scripts, so a page with the same title still reads out.
            if (hold === undefined) live.textContent = '';
            swapped.body.append(live);
            rendered = withoutFragment(landed);
            place = withoutFragment(address);
            recordEntry(win, address, rendered, history);
            // Inside the swap, so a view transition's "after" frame is already where the page lands.
            scrollAfter(win, doc, landed, history);
            // Where the visitor is now, before any script or listener moves them.
            scrolled = lateFragment(win, doc, landed, history);
          },
          press.track,
        );
        const done = swapped;
        if (done === undefined) return;
        // Not the signal: a tab handed to the browser aborts it, and a download leaves this page here.
        onScreen = () => doc.body === done.body && win.__xNavigation === router;
        if (method === 'POST' && answerMovesTab(facts)) {
          untrusted = true;
          forget();
        }
        await runScripts(done.headScripts, ran, onScreen, (fresh) => {
          doc.head.append(fresh);
          owned.add(fresh);
        });
        await runScripts([...done.body.querySelectorAll('script')], ran, onScreen);
        if (onScreen()) landFocus(doc, live, hold);
        // The address, not `landed`: a refusal shown in place stands at its form's page.
        arrived(win.location.href);
        // Scripts and listeners ran: a newer page may have landed, or the router stopped.
        if (mine.signal.aborted) return;
        // The holes, filled as they arrive: the shell painted without them.
        if (unread !== null) {
          fillHoles(doc, unread, ran, mine.signal, scrolled).catch(() =>
            recover(landed, method, () => !mine.signal.aborted),
          );
        }
        unread = null;
        // A newer visit on its way brings a modal of its own.
        if (inflight === undefined || inflight === mine) reconcile();
      } catch {
        recover(landed, method, onScreen);
      }
    } finally {
      unread?.cancel();
      win.clearTimeout(progress);
      if (inflight === mine) {
        inflight = undefined;
        navigatingTo = undefined;
        // Whatever the answer was, a frame nothing filled goes; an open modal is no longer busy.
        modal.settle();
        doc.documentElement.removeAttribute(NAVIGATING_ATTRIBUTE);
        const due = recoverOnSettle;
        recoverOnSettle = undefined;
        due?.();
      }
      // It put nothing on screen: what it brought for its page (`loadStylesheets`) goes with it.
      if (filling !== mine && presented !== mine) mine.abort();
    }
  };

  /**
   * A page nobody rendered is on screen (a swap, a script or a stream that broke): a GET is loaded for
   * real, a POST, never re-sent, is reported. Not over a newer visit on its way, but once that one stayed.
   */
  function recover(landed: string, method: 'GET' | 'POST', onScreen: () => boolean): void {
    const due = (): void => {
      if (left || !onScreen()) return;
      if (method === 'GET') loadInstead(landed);
      else failed(landed, method, 'the answer could not be shown');
    };
    if (inflight === undefined) due();
    else recoverOnSettle = due;
  }

  /**
   * The modal follows the URL's hash, once the page on screen is the URL's: opened (fetched, as a
   * hash address, so a stale one degrades), kept, or dismissed. On start, on Back/Forward, on a
   * typed hash, and after every page swap — a Back onto a modal's entry swaps its page first.
   */
  function reconcile(late?: Event): void {
    // Until that Back lands, the hash still names the modal just left: it would be opened again.
    // `hashchange` (`late`) trails the `popstate` that already came here, by a task a click fits in:
    // what is on its way since is newer, and closing its frame lost that click for good.
    // The address is checked for it alone: every other caller has that entry's page on screen, even
    // where the two differ (a refused POST's page, a query an app wrote into the address bar).
    const at = win.location.href;
    const newer = inflight !== undefined || withoutFragment(at) !== place;
    if (backing || (late !== undefined && newer)) return;
    const wanted = modalAddress(new URL(at).hash, at);
    if (wanted === null) modal.dismiss();
    else if (wanted !== modal.address) {
      void navigate(new URL(wanted, at).href, { history: 'none', fromHash: true });
    }
  }

  const [cancelIntent, stopListening] = interceptNavigation(
    win,
    press,
    modal,
    scroll,
    () => rendered,
    () => untrusted,
    navigate,
    prefetch,
    () => {
      backing = false;
    },
    reconcile,
    keep,
    () => left,
    () => place,
  );

  const router: NavigationRouter = {
    navigate,
    prefetch,
    async refresh(held) {
      // A fresh answer for the page on screen, landing where the visitor is scrolled. Not under
      // an open modal: the page beneath is out of reach, and the swap would take the modal with it.
      // Nor a refused POST's page: its address answers a POST alone.
      if (modal.address !== undefined || rendered !== place) return false;
      cache.delete(rendered);
      scroll.save();
      const run: RefreshRun = { held, settled: false };
      await navigate(rendered, { history: 'none', refresh: run });
      return run.settled;
    },
    openModal(path) {
      const at = win.location.href;
      const address = modalAddress(`#${path}`, at);
      if (address === null) return Promise.resolve();
      return navigate(new URL(address, at).href, { fromHash: true, history: 'push' });
    },
    closeModal: () => modal.close(),
    stop() {
      stopListening();
      // The answer still being read, too: a stopped router mutates nothing after this.
      inflight?.abort();
      abandon();
      modal.dismiss();
      scroll.stop();
      tabs.stop();
      delete win.__xNavigation;
    },
  };
  win.__xNavigation = router;
  restore(win.location.href);
  reconcile();
  return router;
}
