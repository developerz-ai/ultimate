// The swap, step by step, over the fake DOM: what the head keeps and loses, stylesheets before the
// swap and retired after it, islands disposed unless carried, a persisted element's attributes and
// active item re-synced, scripts re-created so they run — once. Chrome proves the same end to end.
import { afterEach, beforeEach, describe, expect, jest, test } from 'bun:test';
import { NAVIGATION_TIMEOUT_MS } from './navigation-deadline';
import { FakeDocument, type FakeElement, h, routerHead } from './navigation-dom-fixture';
import {
  documentHead,
  headPlan,
  loadStylesheets,
  missingStylesheets,
  notePersisted,
  persistedPairs,
  runScripts,
  swapDocument,
  syncPersisted,
  takeStylesheets,
} from './navigation-swap';
import { REVEAL_BODY, REVEAL_CALL } from './stream-scripts';

const dom = (doc: FakeDocument) => doc as unknown as Document;
const el = (node: FakeElement) => node as unknown as Element;
const els = (nodes: readonly FakeElement[]) => nodes as unknown as Element[];

describe('headPlan', () => {
  test('diffs by markup; never a script that runs, never a stylesheet; JSON-LD is replaced', () => {
    const doc = new FakeDocument(
      routerHead('A', [
        h('meta', { name: 'description', content: 'a' }),
        h('script', { type: 'application/ld+json' }, '{"name":"A"}'),
        h('script', {}, 'theme()'),
        h('link', { rel: 'stylesheet', href: '/a.css' }),
      ]),
    );
    const next = new FakeDocument(
      routerHead('B', [
        h('meta', { name: 'description', content: 'b' }),
        h('script', { type: 'application/ld+json' }, '{"name":"B"}'),
      ]),
    );
    const plan = headPlan(els(doc.head.children), els(next.head.children));
    const tags = (list: readonly Element[]) =>
      list.map((e) => (e as unknown as FakeElement).outerHTML);
    expect(tags(plan.remove)).toEqual([
      '<title>A</title>',
      '<meta name="description" content="a"></meta>',
      '<script type="application/ld+json">{"name":"A"}</script>',
    ]);
    expect(tags(plan.add)).toEqual([
      '<title>B</title>',
      '<meta name="description" content="b"></meta>',
      '<script type="application/ld+json">{"name":"B"}</script>',
    ]);
  });
});

describe('stylesheets', () => {
  test('only the ones not loaded yet, resolved against the base', () => {
    const doc = new FakeDocument([h('link', { rel: 'stylesheet', href: '/a.css' })]);
    const next = new FakeDocument([
      h('link', { rel: 'stylesheet', href: '/a.css' }),
      h('link', { rel: 'stylesheet', href: 'b.css' }),
    ]);
    expect(missingStylesheets(dom(doc), dom(next))).toEqual(['https://app.test/b.css']);
  });

  test('a sheet that fails to load does not hang the navigation; each one is owned', async () => {
    const doc = new FakeDocument();
    const owned = new WeakSet<Element>();
    const visit = new AbortController().signal;
    const loaded = await loadStylesheets(
      dom(doc),
      ['https://app.test/ok.css', 'https://app.test/fail.css'],
      owned,
      visit,
    );
    // Reported, never swallowed: the controller must not swap an unstyled page in.
    expect(loaded).toBe(false);
    // The failed one leaves the head, so a later navigation asks for it again.
    expect(doc.head.querySelectorAll('link').map((l) => l.getAttribute('href'))).toEqual([
      'https://app.test/ok.css',
    ]);
    expect(await loadStylesheets(dom(doc), ['https://app.test/b.css'], owned, visit)).toBe(true);
    expect(await loadStylesheets(dom(doc), [], owned, visit)).toBe(true);
    // Owned once a page that links it is shown, and not before: until then its visit takes it back.
    const isOwned = () =>
      doc.head.querySelectorAll('link').map((l) => owned.has(l as unknown as Element));
    expect(isOwned()).toEqual([false, false]);
    const next = ['/ok.css', '/b.css'].map((href) => h('link', { rel: 'stylesheet', href }));
    takeStylesheets(dom(doc), dom(new FakeDocument(next)), owned);
    expect(isOwned()).toEqual([true, true]);
  });

  // Every later `refresh()` yields to a navigation in flight, so one that never ended stopped them all.
  test('a sheet that never answers is a sheet that failed, once the wait is over', async () => {
    const doc = new FakeDocument();
    const hrefs = ['https://app.test/ok.css', 'https://app.test/stalled.css'];
    const visit = new AbortController().signal;
    expect(await loadStylesheets(dom(doc), hrefs, new WeakSet(), visit, 5)).toBe(false);
    expect(doc.head.querySelectorAll('link').map((l) => l.getAttribute('href'))).toEqual([
      'https://app.test/ok.css',
    ]);
  });
});

describe('persisted elements', () => {
  test('pairs only ids present in both; an empty id pairs nothing', () => {
    const current = h('body', {}, [
      h('aside', { 'data-x-persist': 'shell' }),
      h('div', { 'data-x-persist': 'only-here' }),
      h('div', { 'data-x-persist': '' }),
    ]);
    const next = h('body', {}, [
      h('aside', { 'data-x-persist': 'shell' }),
      h('div', { 'data-x-persist': '' }),
      h('div', { 'data-x-persist': 'only-there' }),
    ]);
    const pairs = persistedPairs(el(current), el(next));
    expect(pairs.map(([live]) => live.getAttribute('data-x-persist'))).toEqual(['shell']);
  });

  test("the root takes the next page's attributes; a script's stay; runtime markers stay", () => {
    const doc = new FakeDocument(
      [],
      [h('aside', { 'data-x-persist': 's', 'data-page': 'a', class: 'x' })],
    );
    const kept = doc.body.children[0] as FakeElement;
    notePersisted(dom(doc));
    kept.setAttribute('data-open', 'yes');
    kept.setAttribute('data-x-mounted', '');
    syncPersisted(el(kept), el(h('aside', { 'data-x-persist': 's', class: 'y' })));
    expect(Object.fromEntries(kept.attrs)).toEqual({
      'data-x-persist': 's',
      class: 'y',
      'data-open': 'yes',
      'data-x-mounted': '',
    });
  });

  test('the active item moves — matched by id, else by place — and its class with it', () => {
    const kept = h('nav', { 'data-x-persist': 'nav' }, [
      h('a', { href: '/a', class: 'on', 'aria-current': 'page' }, 'a'),
      h('a', { href: '/b' }, 'b'),
      h('a', { id: 'help', href: '/help' }, 'help'),
      h('span', { 'aria-current': 'step' }),
    ]);
    const incoming = h('nav', { 'data-x-persist': 'nav' }, [
      h('a', { href: '/a' }, 'a'),
      h('a', { href: '/b', class: 'on', 'aria-current': 'page' }, 'b'),
      h('a', { id: 'help', href: '/help', 'aria-current': 'true' }, 'help'),
      // A different element at that place: no counterpart, so the live one only loses its mark.
      h('em'),
    ]);
    syncPersisted(el(kept), el(incoming));
    expect(
      kept.children.map((c) => `${c.getAttribute('aria-current')}:${c.getAttribute('class')}`),
    ).toEqual(['null:null', 'page:on', 'true:null', 'null:null']);
  });

  test('a node detached from its root has no counterpart', () => {
    const kept = h('nav', {}, [h('a', { 'aria-current': 'page' })]);
    const incoming = h('nav');
    const orphan = kept.children[0] as FakeElement;
    orphan.parentElement = null;
    kept.children = [orphan];
    syncPersisted(el(kept), el(incoming));
    expect(orphan.getAttribute('aria-current')).toBeNull();
  });
});

describe('runScripts', () => {
  test('re-created in order: a src once per tab, inline every time, JSON never', async () => {
    const doc = new FakeDocument();
    const body = h('body', {}, [
      h('script', { type: 'application/json' }, '{}'),
      h('script', { src: '/boot.js', defer: '' }),
      h('script', { src: '/seen.js' }),
      h('script', { type: 'module' }, 'hydrate()'),
      h('script', { src: '/fail.js' }),
    ]);
    doc.documentElement.replaceChild(doc.adoptNode(body), doc.body);
    const inline = body.children[3] as FakeElement;
    inline.nonce = 'n0nce';
    const ran = new Set(['https://app.test/seen.js']);
    await runScripts(
      body.querySelectorAll('script') as unknown as HTMLScriptElement[],
      ran,
      () => true,
    );
    expect(doc.ran).toEqual(['/boot.js', 'hydrate()', '/fail.js']);
    expect([...ran].sort()).toEqual([
      'https://app.test/boot.js',
      'https://app.test/fail.js',
      'https://app.test/seen.js',
    ]);
    expect(body.querySelector('script[type="module"]')?.nonce).toBe('n0nce');
  });
});

describe('runScripts, over a script that never answers', () => {
  // The clock is the test's: what must not run before the deadline is asked for before it passes.
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  const STALLED = 'https://app.test/stalled.js';
  /** `scripts` put in the page and set running, over one tab's `ran`. */
  const running = (scripts: FakeElement[], ran = new Set<string>()) => {
    const doc = new FakeDocument();
    const body = h('body', {}, scripts);
    doc.documentElement.replaceChild(doc.adoptNode(body), doc.body);
    const done = runScripts(
      body.querySelectorAll('script') as unknown as HTMLScriptElement[],
      ran,
      () => true,
    ).then(
      () => 'done',
      (error: unknown) => (error as DOMException).name,
    );
    return { doc, ran, done };
  };
  const microtasks = async (): Promise<void> => {
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
  };

  test('nothing after it runs, before the deadline or past it, on its own page or the next to name it', async () => {
    const page = () => [
      h('script', { src: '/stalled.js', defer: '' }),
      h('script', {}, 'needsBoot()'),
    ];
    const first = running(page());
    await microtasks();
    expect(first.doc.ran).toEqual(['/stalled.js']);
    jest.advanceTimersByTime(NAVIGATION_TIMEOUT_MS);
    expect(await first.done).toBe('TimeoutError');
    expect(first.doc.ran).toEqual(['/stalled.js']);
    // Not asked for again: a browser joins the request that stalled, it does not send another.
    const next = running(page(), first.ran);
    await microtasks();
    jest.advanceTimersByTime(NAVIGATION_TIMEOUT_MS);
    expect(await next.done).toBe('TimeoutError');
    expect(next.doc.ran).toEqual([]);
  });

  test('an `async` one holds nothing up, and never stands in the queue of the ordered ones', async () => {
    const { doc, done } = running([
      h('script', { src: '/stalled.js', async: '' }),
      h('script', { src: '/boot.js' }),
      h('script', {}, 'after()'),
    ]);
    expect(await done).toBe('done');
    expect(doc.ran).toEqual(['/stalled.js', '/boot.js', 'after()']);
    // Chrome runs what is placed with `async = false` in order, behind a stalled one of an EARLIER page
    // too: nothing is put in that queue, and the awaits here keep the order.
    expect(doc.body.querySelectorAll('script[src]').map((script) => script.async)).toEqual([
      true,
      true,
    ]);
  });

  test('a page that needs the `async` one an earlier page left stalled does not run without it', async () => {
    const first = running([h('script', { src: '/stalled.js', async: '' })]);
    expect(await first.done).toBe('done');
    jest.advanceTimersByTime(NAVIGATION_TIMEOUT_MS);
    await microtasks();
    const next = running(
      [h('script', { src: '/stalled.js' }), h('script', {}, 'needsIt()')],
      first.ran,
    );
    await microtasks();
    jest.advanceTimersByTime(NAVIGATION_TIMEOUT_MS);
    expect(await next.done).toBe('TimeoutError');
    expect(next.doc.ran).toEqual([]);
  });

  test('the next page waits for one it names too, still on its way from the page before', async () => {
    const first = running([h('script', { src: '/stalled.js' })]);
    await microtasks();
    expect([...first.ran]).toEqual([STALLED]);
    const next = running(
      [h('script', { src: '/stalled.js' }), h('script', {}, 'needsBoot()')],
      first.ran,
    );
    await microtasks();
    expect(next.doc.ran).toEqual([]);
    const boot = first.doc.body.querySelector('script') as FakeElement;
    boot.onload?.();
    expect(await next.done).toBe('done');
    // Asked for once, and its dependent only after it.
    expect(next.doc.ran).toEqual(['needsBoot()']);
  });
});

describe('runScripts over a streamed document', () => {
  test('the reveal runs before the runtime, every reveal stays inline, `async` survives', async () => {
    // What `response.text()` hands the router: every chunk already there, in stream order.
    const doc = new FakeDocument();
    const body = h('body', {}, [
      h('script', {}, REVEAL_BODY),
      h('x-hole', { id: 'x:1' }, 'wait'),
      h('script', { type: 'module', async: '' }, 'runtime()'),
      h('template', { 'data-x-hole': 'x:1' }, 'filled'),
      h('script', {}, REVEAL_CALL),
      h('script', { type: 'module' }, 'hole-runtime()'),
    ]);
    doc.documentElement.replaceChild(doc.adoptNode(body), doc.body);
    await runScripts(
      body.querySelectorAll('script') as unknown as HTMLScriptElement[],
      new Set(),
      () => true,
    );
    expect(doc.ran).toEqual([REVEAL_BODY, 'runtime()', REVEAL_CALL, 'hole-runtime()']);
    expect(body.querySelector('script[async]')?.getAttribute('type')).toBe('module');
  });
});

describe('swapDocument', () => {
  test('one swap: body, persisted node, head level, sheets retired, lang/dir, head scripts to run', async () => {
    const doc = new FakeDocument(
      routerHead('A', [
        h('link', { rel: 'stylesheet', href: '/a.css' }),
        h('link', { rel: 'stylesheet', href: '/shared.css' }),
        h('script', {}, 'theme()'),
        h('script', {}, 'onlyOnA()'),
      ]),
      [h('aside', { 'data-x-persist': 'shell', id: 'kept' }), h('main', {}, 'A')],
      'en',
    );
    doc.documentElement.setAttribute('dir', 'ltr');
    const owned = documentHead(dom(doc));
    // A sheet a script added: the tab's, never retired.
    doc.head.append(h('link', { rel: 'stylesheet', href: '/runtime.css' }));
    const kept = doc.getElementById('kept') as FakeElement;
    const next = new FakeDocument(
      routerHead('B', [
        h('link', { rel: 'stylesheet', href: '/shared.css' }),
        h('link', { rel: 'stylesheet', href: '/b.css' }),
        h('script', {}, 'theme()'),
        h('script', {}, 'onlyOnB()'),
        h('script', { src: '/b.js' }),
      ]),
      [h('aside', { 'data-x-persist': 'shell', id: 'kept' }), h('main', {}, 'B')],
      'es',
    );
    const swapped = swapDocument(dom(doc), dom(next), owned);
    expect(doc.title).toBe('B');
    expect(doc.getElementById('kept')).toBe(kept);
    expect(doc.body.querySelector('main')?.textContent).toBe('B');
    expect(doc.documentElement.getAttribute('lang')).toBe('es');
    expect(doc.documentElement.hasAttribute('dir')).toBe(false);
    expect(doc.head.querySelectorAll('link').map((l) => l.getAttribute('href'))).toEqual([
      '/shared.css',
      '/runtime.css',
    ]);
    // The next page's own sheet is not the swap's to add: the controller loads it BEFORE swapping.
    expect(swapped.headScripts.map((s) => s.getAttribute('src') ?? s.textContent)).toEqual([
      'onlyOnB()',
      '/b.js',
    ]);
    expect(doc.head.querySelectorAll('script:not([src])').map((s) => s.textContent)).toEqual([
      'theme()',
    ]);
  });

  test('retire: false keeps the previous page’s sheets — the next page’s did not load', () => {
    const doc = new FakeDocument(
      routerHead('A', [h('link', { rel: 'stylesheet', href: '/a.css' })]),
    );
    const owned = documentHead(dom(doc));
    const next = new FakeDocument(
      routerHead('B', [h('link', { rel: 'stylesheet', href: '/b.css' })]),
    );
    swapDocument(dom(doc), dom(next), owned, false);
    expect(doc.title).toBe('B');
    expect(doc.head.querySelectorAll('link').map((l) => l.getAttribute('href'))).toEqual([
      '/a.css',
    ]);
  });
});
