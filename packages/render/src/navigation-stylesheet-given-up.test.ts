// The stylesheets of a visit that is given up before its page is shown. They are in the head from the
// moment they are asked for, so one that stays styles the page the visitor is still on.
import { afterEach, describe, expect, test } from 'bun:test';
import { click, currentRouter, page, stopRouter, tab } from './navigation-controller-fixture';
import {
  type FakeDocument,
  type FakeWindow,
  h,
  htmlAnswer,
  settle,
} from './navigation-dom-fixture';

afterEach(stopRouter);

const linked = (doc: FakeDocument, ...hrefs: string[]): FakeDocument => {
  for (const href of hrefs) doc.head.append(h('link', { rel: 'stylesheet', href }));
  return doc;
};

const sheets = (doc: FakeDocument): (string | null)[] =>
  doc.head
    .querySelectorAll('link')
    .map((link) => new URL(link.getAttribute('href') ?? '', 'https://app.test/').pathname);

const styled = (title: string, ...hrefs: string[]) => {
  const key = `page:${title}:${hrefs.join()}`;
  return () => htmlAnswer(key, linked(page(title), ...hrefs));
};

const leave = (win: FakeWindow): void => {
  for (const type of ['pagehide', 'pageshow']) {
    win.dispatchEvent(Object.assign(new Event(type), { persisted: true }));
  }
};

describe('a visit given up while its stylesheets load', () => {
  test('the tab leaves the page: Back shows it in its own styles, and a refresh is heard', async () => {
    const { win, doc, calls } = tab(
      { '/a': styled('A again', '/a.css'), '/b': styled('B', '/b.css', '/stalled.css') },
      linked(page('A'), '/a.css'),
    );
    click(win, 'to-b');
    await settle();
    expect(sheets(doc)).toEqual(['/a.css', '/b.css', '/stalled.css']);
    leave(win);
    // At once: what a page in the back/forward cache still waits for is shown before it ends.
    expect(sheets(doc)).toEqual(['/a.css']);
    await settle();
    expect(doc.title).toBe('A');
    // And the visit is over, though one of its sheets never answers: a refresh yields to one in flight.
    expect(await currentRouter()?.refresh()).toBe(true);
    expect(calls).toEqual(['GET /b soft', 'GET /a refresh']);
  });

  test('a newer one that shows nothing leaves the page as it was', async () => {
    const { win, doc } = tab(
      {
        '/b': styled('B', '/b.css', '/stalled.css'),
        '/c': () => new Response(null, { status: 204 }),
      },
      linked(page('A'), '/a.css'),
    );
    click(win, 'to-b');
    await settle();
    click(win, 'to-c');
    await settle();
    expect(doc.title).toBe('A');
    expect(sheets(doc)).toEqual(['/a.css']);
  });

  // It took the one still on its way for one that had arrived, and showed its page unstyled.
  test('a newer one that needs a sheet still on its way waits for it', async () => {
    const { win, doc } = tab(
      { '/b': styled('B', '/stalled.css'), '/c': styled('C', '/stalled.css') },
      linked(page('A'), '/a.css'),
    );
    click(win, 'to-b');
    await settle();
    click(win, 'to-c');
    await settle();
    expect([doc.title, sheets(doc)]).toEqual(['A', ['/a.css', '/stalled.css']]);
  });
});

test('a refresh that waits for the visitor after all takes its stylesheet with it', async () => {
  const { doc } = tab({ '/a': styled('A2', '/a2.css') }, linked(page('A'), '/a.css'));
  let asked = 0;
  // Free when the refresh starts, typing by the time its page could be swapped in.
  const held = (): boolean => {
    asked += 1;
    return sheets(doc).includes('/a2.css');
  };
  expect(await currentRouter()?.refresh(held)).toBe(false);
  expect(asked).toBeGreaterThan(0);
  expect(doc.title).toBe('A');
  expect(sheets(doc)).toEqual(['/a.css']);
});

describe('a stylesheet whose page was shown', () => {
  test('stays as long as a page links it, and goes with the last one', async () => {
    const { win, doc } = tab(
      { '/b': styled('B', '/a.css', '/b.css'), '/c': styled('C', '/b.css') },
      linked(page('A'), '/a.css'),
    );
    click(win, 'to-b');
    await settle();
    expect(sheets(doc)).toEqual(['/a.css', '/b.css']);
    click(win, 'to-c');
    await settle();
    expect([doc.title, sheets(doc)]).toEqual(['C', ['/b.css']]);
  });

  test('a modal keeps its own while it is open, whatever is given up beside it', async () => {
    const modal = page('M');
    modal.head.append(h('meta', { name: 'ultimate-presentation', content: 'modal' }));
    const { win, doc } = tab(
      {
        '/b': () => htmlAnswer('page:M', linked(modal, '/m.css')),
        '/c': () => new Response(null, { status: 204 }),
      },
      linked(page('A'), '/a.css'),
    );
    click(win, 'to-b');
    await settle();
    expect(doc.querySelector('dialog')).not.toBeNull();
    expect(sheets(doc)).toEqual(['/a.css', '/m.css']);
    click(win, 'to-c');
    leave(win);
    await settle();
    expect(doc.querySelector('dialog')).not.toBeNull();
    expect(sheets(doc)).toEqual(['/a.css', '/m.css']);
  });
});
