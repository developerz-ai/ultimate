// `refresh()` re-reads the page on screen for the SAME visitor: focus stays where it was, nothing
// is announced, no view transition runs, a click in flight survives and an open modal is left
// alone. Each line here is the probe of plan 101 slice 23, failing before `navigation-refresh.ts`.
// Chrome: `packages/cli/e2e/client-navigation-refresh.e2e.test.ts`.
import { afterEach, describe, expect, test } from 'bun:test';
import {
  click,
  currentRouter,
  type Handler,
  page,
  shadowed,
  stopRouter,
  tab,
} from './navigation-controller-fixture';
import {
  FakeDocument,
  type FakeElement,
  type FakeForm,
  h,
  htmlAnswer,
  parsed,
  routerHead,
  settle,
} from './navigation-dom-fixture';
import { STREAM_FLUSH_MARK } from './stream-scripts';

afterEach(stopRouter);

const withInput = (title: string, extra: FakeElement[] = []) =>
  page(title, {}, [h('form', { id: 'search' }, [h('input', { id: 'q', name: 'q' })]), ...extra]);

const modalOf = (title: string) =>
  new FakeDocument(
    routerHead(title, [h('meta', { name: 'ultimate-presentation', content: 'modal' })]),
    [h('main', {}, [h('h1', {}, title)])],
  );

const refreshed = (title: string, extra: FakeElement[] = []): Record<string, Handler> => ({
  '/a': () => htmlAnswer(`page:${title}`, withInput(title, extra)),
});

const refresh = async (): Promise<void> => {
  await currentRouter()?.refresh();
  await settle();
};

describe('refresh()', () => {
  test('focus stays on the control the visitor was in, never moved to <main>', async () => {
    const { doc } = tab(refreshed('A'), withInput('A'));
    doc.getElementById('q')?.focus();
    await refresh();
    expect(doc.activeElement?.tagName).toBe('INPUT');
    expect(doc.activeElement?.id).toBe('q');
    expect(doc.activeElement?.connected).toBe(true);
  });

  test('a control with no id is found by its name in the same form', async () => {
    const field = () => [h('form', { id: 'f' }, [h('input', { name: 'note' })])];
    const { doc } = tab(
      { '/a': () => htmlAnswer('page:named', page('A', {}, field())) },
      page('A', {}, field()),
    );
    doc.querySelector('input')?.focus();
    await refresh();
    expect(doc.activeElement?.getAttribute('name')).toBe('note');
    expect(doc.activeElement?.connected).toBe(true);
  });

  test.each([
    ['no id of its own', {}],
    ['its own id', { id: 'edit' }],
  ])(
    'a form with a field named `id`, and %s, is still the one focus was in',
    async (_name, attrs) => {
      const body = () => [
        h('form', {}, [h('input', { name: 'note' })]),
        shadowed(h('form', attrs, [h('input', { name: 'note', class: 'mine' })]) as FakeForm, 'id'),
      ];
      const { doc } = tab(
        { '/a': () => htmlAnswer('page:rows', page('A', {}, body())) },
        page('A', {}, body()),
      );
      doc.querySelector('input[class="mine"]')?.focus();
      await refresh();
      expect(doc.activeElement?.className).toBe('mine');
      expect(doc.activeElement?.connected).toBe(true);
    },
  );

  test('a control with neither is found by its row, its tag and its place in the row', async () => {
    const rows = () => [
      h('ul', {}, [
        h('li', { 'data-row': 'r1' }, [h('button', {}, 'edit'), h('button', {}, 'drop')]),
        h('li', { 'data-row': 'r2' }, [h('button', {}, 'edit'), h('button', {}, 'drop')]),
      ]),
    ];
    const { doc } = tab(
      { '/a': () => htmlAnswer('page:rows', page('A', {}, rows())) },
      page('A', {}, rows()),
    );
    doc.querySelectorAll('[data-row]')[1]?.querySelectorAll('button')[1]?.focus();
    await refresh();
    const focused = doc.activeElement;
    expect(focused?.textContent).toBe('drop');
    expect(focused?.parentElement?.getAttribute('data-row')).toBe('r2');
    expect(focused?.connected).toBe(true);
  });

  test('a control gone from the new page hands focus to <main>', async () => {
    const { doc } = tab({ '/a': () => htmlAnswer('page:gone', page('A')) }, withInput('A'));
    doc.getElementById('q')?.focus();
    await refresh();
    expect(doc.activeElement?.tagName).toBe('MAIN');
  });

  test('nothing focused before: focus is not moved', async () => {
    const { doc } = tab(refreshed('A'), withInput('A'));
    await refresh();
    expect(doc.activeElement).toBeNull();
  });

  test('the announcer is not written: the title did not change for this visitor', async () => {
    const { doc } = tab(refreshed('A'), withInput('A'));
    await refresh();
    expect(doc.title).toBe('A');
    expect(doc.body.querySelector('[aria-live]')?.textContent).toBe('');
  });

  test('no view transition: the same page is not a new place', async () => {
    const { doc } = tab(refreshed('A'), withInput('A'));
    let transitions = 0;
    doc.startViewTransition = (update) => {
      transitions += 1;
      update();
      const done = Promise.resolve();
      return { updateCallbackDone: done, ready: done, finished: done };
    };
    await refresh();
    expect(transitions).toBe(0);
  });

  test("a click in flight survives: the refresh does nothing, the visitor's page lands", async () => {
    let release = (_r: Response): void => undefined;
    const { win, doc, calls } = tab({
      ...refreshed('A again'),
      '/slow': () =>
        new Promise<Response>((resolve) => {
          release = resolve;
        }),
    });
    click(win, 'to-slow');
    await settle();
    await refresh();
    release(htmlAnswer('page:Slow', page('Slow')));
    await settle();
    expect(calls).toEqual(['GET /slow soft']);
    expect(win.location.href).toBe('https://app.test/slow');
    expect(doc.title).toBe('Slow');
  });

  test('an open modal is left alone: neither it nor the page beneath is fetched again', async () => {
    const modalPage = new FakeDocument(
      routerHead('M', [h('meta', { name: 'ultimate-presentation', content: 'modal' })]),
      [h('main', {}, [h('h1', {}, 'M')])],
    );
    const { win, calls } = tab(
      { ...refreshed('A again'), '/m': () => htmlAnswer('modal:M', modalPage) },
      page('A', {}, [h('a', { id: 'to-m', href: '/m' }, 'm')]),
    );
    click(win, 'to-m');
    await settle();
    expect(win.document.querySelector('dialog')).not.toBeNull();
    await refresh();
    expect(calls).toEqual(['GET /m soft']);
    expect(win.document.querySelector('dialog')).not.toBeNull();
  });

  test('the router answers whether the refresh landed: a swap true, a skip false', async () => {
    const link = () => h('a', { id: 'to-m', href: '/m' }, 'm');
    const { win } = tab(
      { ...refreshed('A again', [link()]), '/m': () => htmlAnswer('modal:M2', modalOf('M')) },
      page('A', {}, [link()]),
    );
    expect(await currentRouter()?.refresh()).toBe(true);
    click(win, 'to-m');
    await settle();
    expect(await currentRouter()?.refresh()).toBe(false);
  });

  test('a refresh behind a click in flight answers false', async () => {
    let release = (_r: Response): void => undefined;
    const { win } = tab({
      ...refreshed('A again'),
      '/slow': () =>
        new Promise<Response>((resolve) => {
          release = resolve;
        }),
    });
    click(win, 'to-slow');
    await settle();
    expect(await currentRouter()?.refresh()).toBe(false);
    release(htmlAnswer('page:Slow2', page('Slow')));
    await settle();
  });

  test('held when the answer arrives (the visitor started typing): nothing is swapped', async () => {
    let release = (_r: Response): void => undefined;
    let typing = false;
    const { doc } = tab(
      {
        '/a': () =>
          new Promise<Response>((resolve) => {
            release = resolve;
          }),
      },
      withInput('A'),
    );
    const before = doc.getElementById('q');
    const ran = currentRouter()?.refresh(() => typing);
    await settle();
    typing = true;
    release(htmlAnswer('page:A-held', withInput('A again')));
    expect(await ran).toBe(false);
    await settle();
    expect(doc.getElementById('q')).toBe(before);
    expect(doc.title).toBe('A');
  });
  test('a refresh that fails on the network fails quietly: no reload under the reader', async () => {
    const { win } = tab({});
    expect(await currentRouter()?.refresh()).toBe('failed');
    await settle();
    expect(win.assigned).toEqual([]);
  });

  // With a service worker a failed request never rejects: the worker answers it.
  test.each([
    ['an offline worker, with an empty 503', () => new Response('', { status: 503 })],
    ['a server too busy, with JSON', () => Response.json({ code: 'X_BUSY' }, { status: 503 })],
    [
      'a server that failed, with its error page',
      () => htmlAnswer('page:500', page('Oops'), { status: 500 }),
    ],
    ['a rate limit, with a 429', () => Response.json({ code: 'X_RATE' }, { status: 429 })],
  ])('a refresh answered by %s keeps the page, and the next one is taken', async (_by, answer) => {
    let broken = true;
    const { doc, win, calls } = tab({
      '/a': () => (broken ? answer() : htmlAnswer('page:A2', page('A2'))),
    });
    const before = doc.body;
    expect(await currentRouter()?.refresh()).toBe('failed');
    await settle();
    expect([win.assigned, doc.body === before, doc.title]).toEqual([[], true, 'A']);
    broken = false;
    await refresh();
    expect(doc.title).toBe('A2');
    expect(calls).toEqual(['GET /a refresh', 'GET /a refresh']);
  });

  test('a page that is gone is the answer: the refresh shows it', async () => {
    const { doc, win } = tab({
      '/a': () => htmlAnswer('page:404', page('Not found'), { status: 404 }),
    });
    await refresh();
    expect([doc.title, win.assigned]).toEqual(['Not found', []]);
  });

  test('a click that is answered by a failure is still the browser’s to load', async () => {
    const { win, calls } = tab({ '/b': () => new Response('', { status: 503 }) });
    await currentRouter()?.navigate('https://app.test/b');
    await settle();
    expect(calls).toEqual(['GET /b soft']);
    expect(win.assigned).toEqual(['https://app.test/b']);
  });

  describe('handed on by a redirect', () => {
    const moved = () =>
      new Response(null, { status: 204, headers: { 'x-ultimate-location': '/b' } });

    test('is still a refresh there: a target that fails keeps the page', async () => {
      const { doc, win, calls } = tab({
        '/a': moved,
        '/b': () => new Response('', { status: 503 }),
      });
      const before = doc.body;
      expect(await currentRouter()?.refresh()).toBe('failed');
      await settle();
      expect(calls).toEqual(['GET /a refresh', 'GET /b refresh']);
      expect([win.assigned, doc.body === before, doc.title]).toEqual([[], true, 'A']);
    });

    test('lands as a visit does: the title read out, the focus on <main>', async () => {
      const { doc, win } = tab(
        { '/a': moved, '/b': () => htmlAnswer('page:B', withInput('B')) },
        withInput('A'),
      );
      doc.getElementById('q')?.focus();
      expect(await currentRouter()?.refresh()).toBe(true);
      await settle();
      expect([doc.title, doc.activeElement?.tagName]).toEqual(['B', 'MAIN']);
      expect([win.assigned, win.location.href]).toEqual([[], 'https://app.test/b']);
      expect(doc.body.querySelector('[aria-live]')?.textContent).toBe('B');
    });

    /** The update a view transition would run once the browser has its picture of the old page. */
    const waiting = (doc: FakeDocument): { update: () => void } => {
      const held = {
        update: (): void => expect.unreachable('the refresh never came to its transition'),
      };
      doc.startViewTransition = (apply) => {
        const { promise, resolve } = Promise.withResolvers<void>();
        held.update = () => {
          apply();
          resolve();
        };
        return { ready: promise, updateCallbackDone: promise, finished: promise };
      };
      return held;
    };

    test('is held while its view transition waits, too', async () => {
      let typing = false;
      const { doc } = tab(
        { '/a': moved, '/b': () => htmlAnswer('page:B', withInput('B')) },
        withInput('A'),
      );
      const transition = waiting(doc);
      const ran = currentRouter()?.refresh(() => typing);
      await settle();
      typing = true;
      transition.update();
      expect(await ran).toBe(false);
      await settle();
      expect(doc.title).toBe('A');
    });

    test('is held while the rest of the modal it was sent to is read', async () => {
      let typing = false;
      parsed.set('page:M', modalOf('M'));
      const chunk = new TextEncoder();
      const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
      const writer = writable.getWriter();
      void writer.write(chunk.encode(`page:M${STREAM_FLUSH_MARK}`));
      const headers = { 'content-type': 'text/html; charset=utf-8' };
      const { doc } = tab(
        { '/a': moved, '/b': () => new Response(readable, { headers }) },
        withInput('A'),
      );
      const ran = currentRouter()?.refresh(() => typing);
      await settle();
      typing = true;
      parsed.set(`page:M${STREAM_FLUSH_MARK}`, modalOf('M'));
      await writer.close();
      expect(await ran).toBe(false);
      await settle();
      expect([doc.title, doc.body.querySelector('dialog')]).toEqual(['A', null]);
    });

    test('has not landed when a click takes over while its view transition waits', async () => {
      const { doc, win } = tab(
        {
          '/a': moved,
          '/b': () => htmlAnswer('page:B', withInput('B')),
          '/c': () => htmlAnswer('page:C', page('C')),
        },
        withInput('A', [h('a', { id: 'to-c', href: '/c' }, 'C')]),
      );
      const transition = waiting(doc);
      const ran = currentRouter()?.refresh();
      await settle();
      delete doc.startViewTransition;
      click(win, 'to-c');
      await settle();
      transition.update();
      expect(await ran).toBe(false);
      await settle();
      expect(doc.title).toBe('C');
    });

    test.each([
      ['a page', () => withInput('B')],
      ['a modal', () => modalOf('B')],
    ])('is held where %s would land, once the visitor types', async (_what, target) => {
      const { promise, resolve } = Promise.withResolvers<Response>();
      let typing = false;
      const { doc, calls } = tab({ '/a': moved, '/b': () => promise }, withInput('A'));
      const ran = currentRouter()?.refresh(() => typing);
      await settle();
      expect(calls).toEqual(['GET /a refresh', 'GET /b refresh']);
      typing = true;
      resolve(htmlAnswer('page:B', target()));
      expect(await ran).toBe(false);
      await settle();
      expect([doc.title, doc.body.querySelector('dialog')]).toEqual(['A', null]);
    });

    test('has landed once the modal it was sent to is open', async () => {
      const { doc } = tab({ '/a': moved, '/b': () => htmlAnswer('page:B', modalOf('B')) });
      expect(await currentRouter()?.refresh()).toBe(true);
      expect(doc.body.querySelector('dialog')).not.toBeNull();
    });
  });
});
