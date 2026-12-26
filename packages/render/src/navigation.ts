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
  /** The page on screen still filling its holes; aborted by the next swap and by `stop()`. */
  let filling: AbortController | undefined;
  /** A broken stream's recovery, held while a newer navigation is on its way (`fill`). */
  let recoverOnSettle: (() => void) | undefined;
  const live = announcer(doc);
  const owned = documentHead(doc);
  notePersisted(doc);
  const tabs = tabSync(win, () => cache.clear());
  const forget = tabs.forget;
  const scroll = scrollKeeper(win, () => rendered);
  // Closing a frame before its answer arrived abandons the request it waits on.
  const modal = modalController(
    win,
    () => rendered,
    ran,
    owned,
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
   * The tab is about to be the browser's: the page on screen stops reading its holes and a held
   * recovery (`fill`) is dropped. Either would otherwise load the page being left, over the load the
   * browser has not committed yet.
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
    // The redirect chain's only exit is `hops >= NAVIGATION_MAX_HOPS`, which `NaN` never meets.
    // `hops` is this router's own recursion counter (nothing outside it can reach `navigate`), so a
    // non-count is a broken caller, not input: it fails CLOSED as an exhausted chain — one request,
    // then the browser loads the page — instead of shipping the error renderer (~2 KB) to every page.
    const asked = options.hops ?? 0;
    const hops = Number.isSafeInteger(asked) && asked >= 0 ? asked : NAVIGATION_MAX_HOPS;
    const method = options.method ?? 'GET';
    // After an answer for another principal or build was shown in place, this tab is no longer
    // trusted to swap: every navigation is a real load (`answerMovesTab`).
    if (untrusted && method === 'GET') {
      if (options.fromHash === true) modal.clear();
      else loadInstead(url);
      return;
    }
    // Its own next hop yields to nobody: what is in flight there is the hop before it.
    if (hops === 0 && refreshYields(options.refresh, inflight)) return;
    const detail = { url, method };
    if (!doc.dispatchEvent(new CustomEvent(NAVIGATE_EVENT, { detail, cancelable: true }))) return;
    inflight?.abort();
    left = false;
    const mine = new AbortController();
    inflight = mine;
    modal.release();
    cancelIntent();
    navigatingTo = withoutFragment(url);
    // A route the document names a modal opens NOW, in the click's own task; the answer fills it.
    if (method === 'GET' && navigatingTo !== rendered) modal.loading(url);
    if (options.history !== 'none') scroll.save();
    const mark = (): void => doc.documentElement.setAttribute(NAVIGATING_ATTRIBUTE, '');
    const progress = showsProgress(options.refresh)
      ? win.setTimeout(mark, NAVIGATION_PROGRESS_DELAY_MS)
      : undefined;
    /** A streamed answer's rest no page took: cancelled on the way out, so its request ends. */
    let unread: PageRest | null = null;
    try {
      let answer: Answer;
      try {
        answer = await answerFor(url, options, mine.signal);
      } catch {
        if (mine.signal.aborted || refreshFailsQuietly(options.refresh)) return;
        // A GET that never arrived is the browser's to try; a POST that failed is never re-sent.
        if (method === 'GET') loadInstead(url);
        else failed(url, method, 'the request failed on the network', false);
        return;
      }
      unread = answer.rest;
      if (mine.signal.aborted) return;
      if (refreshFailsQuietly(options.refresh, answer.status)) return;
      if (method === 'POST') answered(answer);
      const next =
        answer.html === null ? null : new DOMParser().parseFromString(answer.html, 'text/html');
      const facts = responseFactsOf(doc, next, answer, { method, requested: url, hops });
      const verdict = responseVerdict(facts);
      const landed = `${withoutFragment(url)}${new URL(url).hash}`;
      const shown = modal.presentationOf(next, landed, {
        fromHash: options.fromHash === true,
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
            // Still a refresh: a target that fails says nothing of the page on screen either.
            refresh: options.refresh,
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
      // A page answered while a modal is open: the modal goes, and so does its history entry.
      const leave = shown === 'page' ? modal.leaveFor(options.history, landed) : undefined;
      const history = leave === undefined ? options.history : leave === 'back' ? 'none' : leave;
      try {
        // Owned from the moment they are appended: a navigation aborted after this point left its
        // sheets in the head for good, styling every page after it — the next swap retires an
        // owned sheet its page does not link.
        const sheetsLoaded = await loadStylesheets(doc, missingStylesheets(doc, next), owned);
        if (mine.signal.aborted) return;
        // A sheet that did not load (a rolling deploy's other replica serves another build's
        // assets) would swap in an unstyled page: a GET is the browser's to load whole, a refresh
        // ends quietly, a POST (never re-sent) swaps but keeps the sheets the tab already has.
        if (!sheetsLoaded) {
          if (refreshFailsQuietly(options.refresh)) return;
          if (method === 'GET') {
            loadInstead(url);
            return;
          }
        }
        if (shown === 'modal') {
          // A modal is shown whole: its holes are read to the end first.
          let whole = next;
          if (unread !== null) {
            const rest = await drain(unread);
            if (mine.signal.aborted) return;
            whole = new DOMParser().parseFromString(`${answer.html ?? ''}${rest}`, 'text/html');
          }
          await modal.present(whole, addressOf(landed), landed, modalHistory(method, history));
          restore(landed);
          doc.dispatchEvent(new CustomEvent(NAVIGATED_EVENT, { detail: { url: landed } }));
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
        const hold = holdFor(doc, options.refresh, hops > 0);
        if (hold === null) return;
        await swapIn(
          win,
          hold,
          () => {
            // A newer navigation started while the sheets loaded: this answer is no longer asked for.
            if (mine.signal.aborted) return;
            // The page leaving stops reading its holes: nothing of it lands in this one.
            filling?.abort();
            swapped = swapDocument(doc, next, owned, sheetsLoaded);
            // Emptied here and filled after the scripts, so a page with the same title still reads out.
            if (hold === undefined) live.textContent = '';
            swapped.body.append(live);
            rendered = withoutFragment(landed);
            const address = answer.status < 400 ? landed : (options.page ?? landed);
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
        if (method === 'POST' && answerMovesTab(facts)) {
          untrusted = true;
          forget();
        }
        await runScripts(done.headScripts, ran, (fresh) => {
          doc.head.append(fresh);
          owned.add(fresh);
        });
        await runScripts([...done.body.querySelectorAll('script')], ran, (fresh, inert) =>
          inert.replaceWith(fresh),
        );
        landFocus(doc, live, hold);
        // The address, not `landed`: a refusal shown in place stands at its form's page.
        restore(win.location.href);
        doc.dispatchEvent(new CustomEvent(NAVIGATED_EVENT, { detail: { url: landed } }));
        // Scripts and listeners ran since the swap: a newer navigation, or `stop()`, may have
        // taken the body. The holes left unread are then cancelled below, never filled.
        if (!mine.signal.aborted) reconcile();
        if (mine.signal.aborted) return;
        if (unread !== null) {
          fill(unread, landed, method, scrolled);
          unread = null;
        }
      } catch {
        // A swap that failed part-way leaves a page nobody rendered: a GET is loaded for real; a
        // POST's answer cannot be asked for again, so the visitor is told and shown this page.
        if (method === 'GET') {
          abandon();
          loadForReal(win, landed);
        } else failed(url, method, 'the answer could not be shown');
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
        const recover = recoverOnSettle;
        recoverOnSettle = undefined;
        recover?.();
      }
    }
  };

  /**
   * The holes of the page just shown, filled as they arrive: the shell painted without them. A
   * stream that breaks under the page is a page nobody rendered — a GET is loaded for real, a POST
   * (never re-sent) is reported. One the next swap cut short is nobody's failure; one that breaks
   * while the visitor's next page is on its way waits for it, and recovers only if that visit
   * stayed or failed quietly — one that took the body, or handed the tab to the browser, drops it.
   */
  function fill(
    rest: PageRest,
    landed: string,
    method: 'GET' | 'POST',
    scrolled: (() => boolean) | undefined,
  ): void {
    const own = new AbortController();
    filling = own;
    fillHoles(doc, rest, ran, own.signal, scrolled).catch(() => {
      const recover = (): void => {
        if (own.signal.aborted) return;
        if (method === 'GET') loadForReal(win, landed);
        else failed(landed, method, 'the answer could not be shown');
      };
      if (inflight === undefined) recover();
      else recoverOnSettle = recover;
    });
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
      const address = modalAddress(`#${path}`, win.location.href);
      if (address === null) return Promise.resolve();
      return navigate(new URL(address, win.location.href).href, {
        fromHash: true,
        history: 'push',
      });
    },
    closeModal: () => modal.close(),
    stop() {
      stopListening();
      // The answer still being read, too: a stopped router mutates nothing after this.
      inflight?.abort();
      filling?.abort();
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
