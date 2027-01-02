/**
 * Puts a fetched document in place of the current one, in one order: its stylesheets loaded (no
 * unstyled frame), this page's islands disposed, the body replaced with persisted elements carried
 * across, the head brought level, and the document's own scripts run — which re-runs the ONE
 * island bootstrap (`hydrate.ts`'s runtime) over the new body. There is no second mount path.
 */

import { disposeIslands } from './island-dispose';
import { NAVIGATION_TIMEOUT_MS } from './navigation-deadline';
import { NAVIGATION_PERSIST_ATTRIBUTE } from './navigation-rules';

const STYLESHEET = 'link[rel~="stylesheet"]';

const isStylesheet = (el: Element): boolean =>
  el.tagName === 'LINK' && /\bstylesheet\b/i.test(el.getAttribute('rel') ?? '');

/** A script type the parser executes — JSON (island props, JSON-LD) is data. */
const executes = (script: Element): boolean =>
  script.tagName === 'SCRIPT' && !/json$/i.test(script.getAttribute('type') ?? '');

/**
 * Diffed by markup: everything but a script that executes (it ran, or runs through `runScripts`)
 * and a stylesheet (loaded before the swap, retired after it). JSON-LD is data, so it is replaced.
 */
const isDiffed = (el: Element): boolean => !executes(el) && !isStylesheet(el);

/**
 * The head, brought level by MARKUP: a tag identical in both stays (no reflow, no refetch), one
 * only this document has goes, one only the next has arrives. Covers every route-owned tag —
 * title, description, robots, canonical, alternates, Open Graph, JSON-LD — without a list of
 * names that the next SEO tag would be missing from.
 */
export function headPlan(
  current: readonly Element[],
  next: readonly Element[],
): { readonly remove: readonly Element[]; readonly add: readonly Element[] } {
  const have = new Set(current.filter(isDiffed).map((el) => el.outerHTML));
  const want = new Set(next.filter(isDiffed).map((el) => el.outerHTML));
  return {
    remove: current.filter((el) => isDiffed(el) && !want.has(el.outerHTML)),
    add: next.filter((el) => isDiffed(el) && !have.has(el.outerHTML)),
  };
}

/** The address of a sheet of either document as this one reads it: a parsed page has none of its own. */
const hrefIn = (doc: Document, link: Element): string =>
  new URL(link.getAttribute('href') ?? '', doc.baseURI).href;

/** The next document's stylesheets this one has not loaded, as hrefs. */
export function missingStylesheets(doc: Document, next: Document): readonly string[] {
  const loaded = new Set(
    [...doc.querySelectorAll<HTMLLinkElement>(STYLESHEET)].map((link) => link.href),
  );
  return [...next.querySelectorAll<HTMLLinkElement>(STYLESHEET)]
    .map((link) => hrefIn(doc, link))
    .filter((href) => !loaded.has(href));
}

/** Whether `el` loaded, once `place` put it in the document. Settles never where its connection stalled. */
const loads = (el: HTMLLinkElement | HTMLScriptElement, place: () => void): Promise<boolean> =>
  new Promise((done) => {
    el.onload = () => done(true);
    el.onerror = () => done(false);
    place();
  });

/**
 * `arrival`, or `'stalled'` once `waitMs` passed. The browser bounds neither a sheet nor a script: the
 * navigation stayed in flight behind one, and every later `refresh()` yielded to that.
 */
function inTime(
  arrival: Promise<boolean> | undefined,
  waitMs: number,
): Promise<boolean | 'stalled' | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stalled = new Promise<'stalled'>((done) => {
    timer = setTimeout(() => done('stalled'), waitMs);
  });
  return Promise.race([arrival, stalled]).finally(() => clearTimeout(timer));
}

/**
 * Resolves once every sheet loaded OR failed — a missing sheet must not hang the navigation — to
 * whether ALL of them loaded. A failed one leaves the head (a later navigation asks for it again
 * rather than trusting a dead link); the caller decides what an unstyled answer becomes.
 *
 * In the head it styles the page on screen, which is another one until the swap. So each goes the
 * moment `visit` aborts, unless a page took it (`takeStylesheets`): the one shown from the
 * back/forward cache wore what the visit that left it had been loading.
 */
export async function loadStylesheets(
  doc: Document,
  hrefs: readonly string[],
  owned: WeakSet<Element>,
  visit: AbortSignal,
  waitMs = NAVIGATION_TIMEOUT_MS,
): Promise<boolean> {
  const loaded = await Promise.all(
    hrefs.map(async (href) => {
      const link = doc.createElement('link');
      link.rel = 'stylesheet';
      link.href = href;
      visit.addEventListener('abort', () => {
        if (owned.has(link)) return;
        link.remove();
        // Out of the document it never answers, and the visit would wait for it.
        link.onerror?.('');
      });
      const arrived =
        (await inTime(
          loads(link, () => doc.head.append(link)),
          waitMs,
        )) === true;
      if (!arrived) link.remove();
      return arrived;
    }),
  );
  return loaded.every(Boolean);
}

/**
 * `next` is shown: the sheets it links are the document's from now on (`owned`). `retire` takes away
 * the page before's own, never a sheet a script added (not `owned`), never one both pages link.
 */
export function takeStylesheets(
  doc: Document,
  next: Document,
  owned: WeakSet<Element>,
  retire = false,
): void {
  const sheets = (of: Document): HTMLLinkElement[] =>
    [...of.head.querySelectorAll('link')].filter(isStylesheet);
  const linked = new Set(sheets(next).map((link) => hrefIn(doc, link)));
  for (const sheet of sheets(doc)) {
    if (linked.has(hrefIn(doc, sheet))) owned.add(sheet);
    else if (retire && owned.has(sheet)) sheet.remove();
  }
}

/** `[data-x-persist="id"]` present in BOTH documents: the live element moves into the next body. */
export function persistedPairs(
  current: ParentNode,
  next: ParentNode,
): readonly (readonly [Element, Element])[] {
  const pairs: (readonly [Element, Element])[] = [];
  for (const incoming of next.querySelectorAll(`[${NAVIGATION_PERSIST_ATTRIBUTE}]`)) {
    const id = incoming.getAttribute(NAVIGATION_PERSIST_ATTRIBUTE) ?? '';
    const live = [...current.querySelectorAll(`[${NAVIGATION_PERSIST_ATTRIBUTE}]`)].find(
      (el) => el.getAttribute(NAVIGATION_PERSIST_ATTRIBUTE) === id,
    );
    if (id !== '' && live !== undefined) pairs.push([live, incoming]);
  }
  return pairs;
}

/**
 * `inert` again, as an element that runs: one parsed by `DOMParser` never does, wherever it is put. Its
 * `async` is never set to `false`: that is the browser's own queue, which outlives the page, and one
 * script stalled in it holds back every later page's. Order is `runScripts`' to keep, by waiting.
 */
function runnable(inert: HTMLScriptElement): HTMLScriptElement {
  const fresh = inert.ownerDocument.createElement('script');
  for (const attr of inert.attributes) fresh.setAttribute(attr.name, attr.value);
  // `nonce` is hidden from the attribute once parsed; the property still carries it.
  if (inert.nonce) fresh.nonce = inert.nonce;
  fresh.textContent = inert.textContent;
  return fresh;
}

/**
 * What became of each script placed, by URL: a page counts one as run from the moment it is placed.
 * One that stalled is not asked for again, but waited on: a browser joins the request to that one.
 */
const arrivals = new Map<string, Promise<boolean>>();

/**
 * Re-creates executable scripts so they run. A `src` this tab already ran is left alone (the page
 * boot runs once per tab, as it does once per load); an inline one runs again — the hydration
 * runtime, which skips every island it already visited. In document order, each `src` awaited, so a
 * deferred boot still runs before the island modules that follow it. `place` puts the fresh copy
 * where it belongs: in place of the inert one in a body, appended to the head. A `src` is recorded
 * only once it is IN the document.
 *
 * Stops once the page they are of is not `onScreen`: placed in the next one's head, they would run there,
 * and in a body that is gone they would count as run and never have. A newer visit that is only on its
 * way takes nothing from this page, for it may stay (a `204`, a download).
 *
 * Rejects when one has not answered by `NAVIGATION_TIMEOUT_MS`: what follows reads what it sets up, so nothing does,
 * and the caller recovers the page. One that FAILED is passed over, as a browser does. An `async` one
 * was never promised an order and holds nothing up (an analytics tag behind a firewall reloads nobody).
 */
export async function runScripts(
  scripts: readonly HTMLScriptElement[],
  ran: Set<string>,
  onScreen: () => boolean,
  place: (fresh: HTMLScriptElement, inert: HTMLScriptElement) => void = (fresh, inert) =>
    inert.replaceWith(fresh),
): Promise<void> {
  for (const inert of scripts) {
    if (!onScreen()) return;
    if (!executes(inert)) continue;
    const src = inert.getAttribute('src');
    if (src === null) {
      place(runnable(inert), inert);
      continue;
    }
    const url = new URL(src, inert.ownerDocument.baseURI).href;
    const ordered = !inert.hasAttribute('async');
    if (!ran.has(url)) {
      const fresh = runnable(inert);
      const put = (): void => {
        place(fresh, inert);
        ran.add(url);
      };
      arrivals.set(url, loads(fresh, put));
    }
    if (ordered && (await inTime(arrivals.get(url), NAVIGATION_TIMEOUT_MS)) === 'stalled') {
      throw new DOMException(`${url} did not answer`, 'TimeoutError');
    }
  }
}

/**
 * The attributes a server document put on each persisted root: taken when the router starts (before
 * any island or app script has run) and after every sync — the only ones a later page may remove.
 */
const serverAttributes = new WeakMap<Element, ReadonlySet<string>>();

/** Snapshot the document's persisted roots; call once, when the router starts. */
export function notePersisted(doc: Document): void {
  for (const el of doc.querySelectorAll(`[${NAVIGATION_PERSIST_ATTRIBUTE}]`)) {
    serverAttributes.set(el, new Set(el.getAttributeNames()));
  }
}

/** Attributes the hydration runtime sets on an island root: the live element's, never a page's. */
const RUNTIME_ATTRIBUTES: ReadonlySet<string> = new Set(['data-x-mounted', 'data-x-failed']);

/** Where `el` (under `from`) sits under `to`: by id, else by the same child path and tag. */
function counterpart(el: Element, from: Element, to: Element): Element | null {
  if (el.id !== '') {
    const byId = [...to.querySelectorAll('[id]')].find((other) => other.id === el.id);
    if (byId !== undefined) return byId;
  }
  const path: number[] = [];
  for (let at: Element = el; at !== from; ) {
    const parent: Element | null = at.parentElement;
    if (parent === null) return null;
    path.unshift([...parent.children].indexOf(at));
    at = parent;
  }
  let walked: Element | undefined = to;
  for (const index of path) walked = walked?.children[index];
  return walked !== undefined && walked.tagName === el.tagName ? walked : null;
}

/** `name` on `el` as `from` has it: the same value, or none. */
const level = (el: Element, name: string, from: Element): void => {
  const value = from.getAttribute(name);
  if (value === null) el.removeAttribute(name);
  else el.setAttribute(name, value);
};

/**
 * A persisted element keeps its node, its state and its islands — and takes the incoming page's
 * word for what it SAYS about the page: the root's attributes, and every descendant's
 * `aria-current` with the `class` that styles it (the sidebar's active item moves).
 */
export function syncPersisted(kept: Element, incoming: Element): void {
  // Only what a server document said may be unsaid: an attribute a script set at run time (a
  // collapsed state, an island's marker) is the tab's, and survives like the node it sits on.
  const said = serverAttributes.get(kept) ?? new Set(kept.getAttributeNames());
  for (const name of said) {
    if (!incoming.hasAttribute(name) && !RUNTIME_ATTRIBUTES.has(name)) kept.removeAttribute(name);
  }
  for (const attr of incoming.attributes) kept.setAttribute(attr.name, attr.value);
  serverAttributes.set(kept, new Set(incoming.getAttributeNames()));
  const pairs = new Map<Element, Element | null>();
  for (const el of kept.querySelectorAll('[aria-current]')) {
    pairs.set(el, counterpart(el, kept, incoming));
  }
  for (const el of incoming.querySelectorAll('[aria-current]')) {
    const live = counterpart(el, incoming, kept);
    if (live !== null) pairs.set(live, el);
  }
  for (const [live, next] of pairs) {
    if (next === null) live.removeAttribute('aria-current');
    else for (const name of ['aria-current', 'class']) level(live, name, next);
  }
}

/**
 * The head elements a server DOCUMENT put there — the only ones a swap may take away. Anything a
 * script added at run time (a CSS-in-JS `<style>`, an analytics tag, a persisted island's own
 * sheet) is the tab's, not the page's, and outlives every navigation as it would have outlived the
 * page's own scripts.
 */
export function documentHead(doc: Document): WeakSet<Element> {
  return new WeakSet(doc.head.children);
}

/**
 * The swap itself, after the caller decided the answer IS a page for this tab. Synchronous from
 * the dispose to the head, so a view transition's "after" snapshot is one consistent document.
 * `owned` is `documentHead`'s set, kept by the caller across swaps and grown by each one.
 * `retire: false` when one of the next page's sheets did not load: the previous page's sheets are
 * then the only styling the tab has, and stay until a swap whose sheets all arrived.
 */
export function swapDocument(
  doc: Document,
  next: Document,
  owned: WeakSet<Element>,
  retire = true,
): Swapped {
  // Read before the head moves: `next.title` reads the `<title>` element, which the plan adopts.
  const title = next.title;
  // Inline head scripts by TEXT: one this page already ran (the theme boot, on every document)
  // is not run again; one only the next page has runs once; one only this page had is dropped.
  const inline = (head: HTMLHeadElement): HTMLScriptElement[] =>
    [...head.querySelectorAll('script')].filter((s) => executes(s) && !s.hasAttribute('src'));
  const ranInline = new Set(inline(doc.head).map((s) => s.textContent));
  const nextInline = new Set(inline(next.head).map((s) => s.textContent));
  const headScripts = [...next.head.querySelectorAll('script')].filter(
    (script) =>
      executes(script) && (script.hasAttribute('src') || !ranInline.has(script.textContent)),
  );
  for (const stale of inline(doc.head)) {
    if (owned.has(stale) && !nextInline.has(stale.textContent)) stale.remove();
  }
  const pairs = persistedPairs(doc.body, next.body);
  const live = pairs.map(([el]) => el);
  disposeIslands(doc.body, (island) => live.some((kept) => kept.contains(island)));
  for (const [kept, incoming] of pairs) {
    syncPersisted(kept, incoming);
    incoming.replaceWith(kept);
  }
  const body = doc.adoptNode(next.body);
  doc.documentElement.replaceChild(body, doc.body);
  const plan = headPlan(
    [...doc.head.children].filter((el) => owned.has(el)),
    [...next.head.children],
  );
  for (const el of plan.remove) el.remove();
  for (const el of plan.add) {
    doc.head.append(doc.adoptNode(el));
    owned.add(el);
  }
  // Retired only now, after the next page's sheets loaded.
  takeStylesheets(doc, next, owned, retire);
  // `lang` and `dir` are the document's; `data-theme` and the rest belong to this tab's scripts.
  for (const name of ['lang', 'dir']) {
    level(doc.documentElement, name, next.documentElement);
  }
  doc.title = title;
  return { body, headScripts };
}

/** What the caller still owes the new document once the view transition has painted it. */
export interface Swapped {
  readonly body: HTMLElement;
  /** The next page's `<script src>` in its head, still inert — `runScripts` them into the head. */
  readonly headScripts: readonly HTMLScriptElement[];
}
