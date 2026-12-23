// A form on the router: what is navigated, what is sent and how many times, and the page a refused or
// unanswered POST leaves behind. The router's other verdicts are `navigation.test.ts`.
import { afterEach, describe, expect, test } from 'bun:test';
import { answers, click, fire, page, stopRouter, tab } from './navigation-controller-fixture';
import {
  type FakeElement,
  type FakeForm,
  type FakeWindow,
  h,
  htmlAnswer,
  settle,
} from './navigation-dom-fixture';
import { NAVIGATION_ERROR_EVENT } from './navigation-rules';

afterEach(stopRouter);

const hand303 = () =>
  new Response(null, { status: 204, headers: { 'x-ultimate-location': '/done' } });

describe('forms', () => {
  const form = (attrs: Record<string, string>, fields: [string, string][]) => {
    const f = h('form', { id: 'f', ...attrs }) as FakeForm;
    f.fields = fields;
    return f;
  };
  const submit = (win: FakeWindow, submitter: FakeElement | null = null) =>
    fire(win, 'submit', win.document.getElementById('f'), { submitter });

  test("a GET navigates to its query; a target is the browser's", async () => {
    const { win, calls } = tab(
      { '/search': () => htmlAnswer('page:S', page('S')) },
      page('A', {}, [form({ action: '/search' }, [['q', 'x']])]),
    );
    const f = win.document.getElementById('f') as FakeElement;
    f.setAttribute('target', '_blank');
    expect(submit(win).defaultPrevented).toBe(false);
    f.removeAttribute('target');
    expect(submit(win).defaultPrevented).toBe(true);
    await settle();
    expect(calls).toEqual(['GET /search?q=x soft']);
  });

  test('a POST is sent once with its fields and the submitter; its 303 is followed', async () => {
    let body = '';
    const { win, doc, calls } = tab(
      {
        '/send': (init) => {
          body = String(init?.body);
          return hand303();
        },
        '/done': () => htmlAnswer('page:Done', page('Done')),
      },
      page('A', {}, [form({ method: 'post', action: '/send' }, [['name', 'ada']])]),
    );
    submit(win, h('button', { name: 'go', value: '1' }));
    await settle();
    expect(calls).toEqual(['POST /send soft', 'GET /done soft']);
    expect(body).toBe('name=ada&go=1');
    expect(doc.title).toBe('Done');
  });

  test('a multipart POST sends the FormData itself', async () => {
    let sent: unknown;
    const { win } = tab(
      {
        '/send': (init) => {
          sent = init?.body;
          return new Response(null, { status: 204 });
        },
      },
      page('A', {}, [
        form({ method: 'post', action: '/send', enctype: 'multipart/form-data' }, [['a', '1']]),
      ]),
    );
    submit(win);
    await settle();
    expect(sent).toBeInstanceOf(FormData);
  });

  test('a POST that fails is never re-sent: the error event, whose default loads this page', async () => {
    const { win, doc, calls } = tab(
      {},
      page('A', {}, [form({ method: 'post', action: '/send' }, [])]),
    );
    const reasons: string[] = [];
    doc.addEventListener(NAVIGATION_ERROR_EVENT, (e) =>
      reasons.push((e as CustomEvent).detail.reason),
    );
    submit(win);
    await settle();
    expect(calls).toEqual(['POST /send soft']);
    expect(reasons).toEqual(['the request failed on the network']);
    expect(win.assigned).toEqual(['https://app.test/a']);
    // The browser is loading the page: its form is not the visitor's again until the page is back.
    submit(win);
    await settle();
    expect(calls).toHaveLength(1);
    win.dispatchEvent(new Event('pageshow'));
    doc.addEventListener(NAVIGATION_ERROR_EVENT, (e) => e.preventDefault());
    submit(win);
    await settle();
    expect(calls).toEqual(['POST /send soft', 'POST /send soft']);
    expect(win.assigned).toHaveLength(1);
  });

  test('the error event’s default on a page with a fragment reloads it: `assign` would only scroll', async () => {
    const { win } = tab({}, page('A', {}, [form({ method: 'post', action: '/send' }, [])]));
    win.history.replaceState(null, '', 'https://app.test/a#top');
    submit(win);
    await settle();
    expect(win.assigned).toEqual(['reload']);
    win.dispatchEvent(new Event('pageshow'));
    // An empty fragment is one too, though `URL.hash` reads it as none.
    win.history.replaceState(null, '', 'https://app.test/a#');
    submit(win);
    await settle();
    expect(win.assigned).toEqual(['reload', 'reload']);
  });

  test('an opaque redirect or a failed swap after a POST is the error event, never a resubmit', async () => {
    const { win, doc } = tab(
      {
        '/send': () =>
          ({ type: 'opaqueredirect', status: 0, headers: new Headers() }) as unknown as Response,
      },
      page('A', {}, [form({ method: 'post', action: '/send' }, [])]),
    );
    const reasons: string[] = [];
    doc.addEventListener(NAVIGATION_ERROR_EVENT, (e) => {
      e.preventDefault();
      reasons.push((e as CustomEvent).detail.reason);
    });
    submit(win);
    await settle();
    expect(reasons).toEqual(['a redirect no framework server handed over']);
  });

  // The address bar named the action: a reload there was a GET of an address that answers a POST
  // alone, and Back left the site for whatever was before the form.
  test('a POST refused with a page: shown at the form’s address, and Back is the form', async () => {
    const { win, doc, calls } = tab(
      {
        '/send': () => htmlAnswer('page:No', page('No'), { status: 401 }),
        '/a': () => htmlAnswer('page:A2', page('A2')),
      },
      page('A', {}, [form({ method: 'post', action: '/send' }, [])]),
    );
    submit(win);
    await settle();
    expect(doc.title).toBe('No');
    expect(win.entries.map((entry) => entry.url)).toEqual([
      'https://app.test/a',
      'https://app.test/a',
    ]);
    win.go(-1);
    await settle();
    expect(calls).toEqual(['POST /send soft', 'GET /a soft']);
    expect(doc.title).toBe('A2');
  });

  test('a POST no server answered: the page stays, its form says so, and it can be sent again', async () => {
    const words = h('meta', { name: 'ultimate-navigation-unsent', content: 'Not sent.' });
    const sent = form({ method: 'post', action: '/send' }, []);
    const on = page('A', {}, [sent]);
    on.head.append(words);
    const { win, calls } = tab({}, on);
    submit(win);
    await settle();
    expect(win.assigned).toEqual([]);
    expect(sent.querySelector('[role="alert"]')?.textContent).toBe('Not sent.');
    submit(win);
    expect(calls).toHaveLength(2);
    expect(sent.querySelector('[role="alert"]')).toBeNull();
  });

  test('a POST answered in place for another principal: shown, then every navigation is real', async () => {
    const { win, doc, calls } = tab(
      {
        '/send': () => htmlAnswer('page:Other', page('Other', { scope: 'member:2' }), {}),
        '/b': answers.b,
      },
      page('A', {}, [form({ method: 'post', action: '/send' }, [])]),
    );
    submit(win);
    await settle();
    expect(doc.title).toBe('Other');
    click(win, 'to-b');
    fire(doc, 'focusin', doc.getElementById('to-c'));
    await settle();
    expect(win.assigned).toEqual(['https://app.test/b']);
    expect(calls).toEqual(['POST /send soft']);
    const f = form({ method: 'post', action: '/send' }, []);
    doc.body.append(f);
    expect(submit(win).defaultPrevented).toBe(false);
  });
});
