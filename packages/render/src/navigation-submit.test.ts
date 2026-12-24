// One submission is one write, on the router's own listener: which submits are refused while one is
// in flight, which are never this guard's, and everything that gives a form back. The person's half
// — a real double click, bfcache, Stop — is `packages/cli/e2e/client-navigation-submit.e2e.test.ts`.
import { afterEach, describe, expect, test } from 'bun:test';
import { fire, page, shadowed, stopRouter, tab } from './navigation-controller-fixture';
import { NAVIGATION_TIMEOUT_MS } from './navigation-deadline';
import { type FakeForm, h, htmlAnswer, settle } from './navigation-dom-fixture';
import { bodyOf, control, tabStorage } from './navigation-draft-fixture';
import { NAVIGATION_ERROR_EVENT } from './navigation-rules';

afterEach(stopRouter);

const form = (id: string, attrs: Record<string, string> = {}): FakeForm =>
  h('form', { id, method: 'post', action: '/send', ...attrs }, [
    h('button', { id: `${id}-save`, type: 'submit', name: 'intent', value: 'save' }),
    h('button', { id: `${id}-shut`, type: 'submit', 'aria-disabled': 'true' }),
    h('button', { id: `${id}-more`, type: 'button' }),
  ]) as FakeForm;

/** `/send` answered by hand, and a page with two forms posting to it. */
const rig = (attrs: Record<string, string> = {}) => {
  const answers: ((response: Response | Error) => void)[] = [];
  const held = (): Promise<Response> =>
    new Promise((resolve, reject) => {
      answers.push((answer) => (answer instanceof Response ? resolve(answer) : reject(answer)));
    });
  const { win, doc, calls } = tab(
    { '/send': held, '/slow': held, '/done': () => htmlAnswer('page:Done', page('Done')) },
    page('A', {}, [form('f', attrs), form('g')]),
  );
  const submit = (id: string, fields: Record<string, unknown> = {}): Event =>
    fire(win, 'submit', doc.getElementById(id), { submitter: null, ...fields });
  const busy = (id: string): (string | null | undefined)[] => [
    doc.getElementById(id)?.getAttribute('aria-busy'),
    ...['save', 'shut', 'more'].map((name) =>
      doc.getElementById(`${id}-${name}`)?.getAttribute('aria-disabled'),
    ),
  ];
  return { win, doc, calls, answers, submit, busy };
};
const IDLE = [null, null, 'true', null];
const BUSY = ['true', 'true', 'true', null];
const to = (location: string): Response =>
  new Response(null, { status: 204, headers: { 'x-ultimate-location': location } });

describe('a form with a submission in flight', () => {
  test('says so, and refuses its second submit whichever button made it', async () => {
    const { doc, calls, answers, submit, busy } = rig();
    expect(busy('f')).toEqual(IDLE);
    submit('f');
    expect(busy('f')).toEqual(BUSY);
    expect(submit('f').defaultPrevented).toBe(true);
    expect(submit('f', { submitter: doc.getElementById('f-save') }).defaultPrevented).toBe(true);
    expect(calls).toEqual(['POST /send soft']);
    answers[0]?.(new Response(null, { status: 204 }));
    await settle();
    // Answered: the marks this guard made are gone, the app's own is not.
    expect(busy('f')).toEqual(IDLE);
    submit('f');
    expect(calls).toHaveLength(2);
  });

  test('a field named `elements` is a field: sent once, its buttons marked and given back', async () => {
    const { doc, calls, answers, submit, busy } = rig();
    shadowed(doc.getElementById('f') as FakeForm, 'elements');
    expect(submit('f').defaultPrevented).toBe(true);
    expect(busy('f')).toEqual(BUSY);
    submit('f');
    expect(calls).toEqual(['POST /send soft']);
    answers[0]?.(new Response(null, { status: 204 }));
    await settle();
    expect(busy('f')).toEqual(IDLE);
  });

  test('stays busy until the page its redirect names is shown', async () => {
    const { calls, answers, submit, busy } = rig();
    submit('f');
    answers[0]?.(to('/slow'));
    await settle();
    expect(calls).toEqual(['POST /send soft', 'GET /slow soft']);
    expect(busy('f')).toEqual(BUSY);
    submit('f');
    expect(calls).toHaveLength(2);
  });

  test('another form is another intent', () => {
    const { calls, submit, busy } = rig();
    submit('f');
    submit('g');
    expect(calls).toEqual(['POST /send soft', 'POST /send soft']);
    expect(busy('g')).toEqual(BUSY);
  });

  test('a failure the app keeps the page for gives the form back', async () => {
    const { doc, calls, answers, submit, busy } = rig();
    doc.addEventListener(NAVIGATION_ERROR_EVENT, (event) => event.preventDefault());
    submit('f');
    answers[0]?.(new TypeError('network'));
    await settle();
    expect(busy('f')).toEqual(IDLE);
    submit('f');
    expect(calls).toHaveLength(2);
  });

  test('a stopped router leaves no form busy', () => {
    const { submit, busy } = rig({ 'data-x-reload': '' });
    submit('f');
    stopRouter();
    expect(busy('f')).toEqual(IDLE);
  });
});

describe('two forms of one page, one after the other', () => {
  test('the second submit ends the first: a late answer to that one touches no text', async () => {
    const scoped = { scope: 'member:1' };
    const typed = (id: string, value = ''): FakeForm =>
      h('form', { id, method: 'post', action: '/send' }, [
        control('textarea', 'body', '', { value }),
      ]) as FakeForm;
    const answers: ((response: Response) => void)[] = [];
    const signals: (AbortSignal | null | undefined)[] = [];
    const { win, doc } = tab(
      {
        // Answers whatever its signal says: the harshest case, one already on its way back.
        '/send': (init) => {
          signals.push(init?.signal);
          return new Promise((resolve) => answers.push(resolve));
        },
      },
      page('A', scoped, [typed('f', 'first'), typed('g', 'second')]),
    );
    Object.assign(win, { sessionStorage: tabStorage() });
    for (const id of ['f', 'g']) fire(win, 'submit', doc.getElementById(id), { submitter: null });
    expect(signals.map((signal) => signal?.aborted)).toEqual([true, false]);
    answers[0]?.(new Response(null, { status: 204 }));
    await settle();
    const refused = page('Refused', scoped, [typed('f'), typed('g')]);
    answers[1]?.(htmlAnswer('page:refused-second', refused, { status: 422 }));
    await settle();
    expect(doc.title).toBe('Refused');
    expect(bodyOf(doc.getElementById('g') as FakeForm)).toBe('second');
  });
});

describe('a form the browser submits itself', () => {
  test('one write too: the first is the browser’s, the second is refused', () => {
    const { calls, submit, busy } = rig({ 'data-x-reload': '' });
    expect(submit('f').defaultPrevented).toBe(false);
    expect(busy('f')).toEqual(BUSY);
    expect(submit('f').defaultPrevented).toBe(true);
    expect(calls).toEqual([]);
  });

  test('given back when the page comes back, and at the deadline whatever happened', () => {
    const { win, submit, busy } = rig({ 'data-x-reload': '' });
    const timers = win.holdTimers();
    submit('f');
    win.dispatchEvent(new Event('pageshow'));
    expect(busy('f')).toEqual(IDLE);
    timers.advance(1000);
    submit('f');
    // The first submission's deadline went with it: it never frees the second one early.
    timers.advance(NAVIGATION_TIMEOUT_MS - 1);
    expect(busy('f')).toEqual(BUSY);
    timers.advance(1);
    expect(busy('f')).toEqual(IDLE);
  });

  test('given back when the navigation is stopped, or turns out to be a file', () => {
    const { win, submit, busy } = rig({ 'data-x-reload': '' });
    submit('f');
    win.navigation.dispatchEvent(new Event('navigateerror'));
    expect(busy('f')).toEqual(IDLE);
  });

  test('a page restored while the router’s own POST is in flight frees nothing', () => {
    const { win, submit, busy } = rig();
    submit('f');
    win.dispatchEvent(new Event('pageshow'));
    expect(busy('f')).toEqual(BUSY);
  });

  test.each([
    ['a GET', { method: 'get', action: '/a', 'data-x-reload': '' }, {}],
    ['another tab', { target: '_blank' }, {}],
    ['a dialog', { method: 'dialog' }, {}],
  ])('%s is not a write of this tab', (_name, attrs) => {
    const { submit, busy } = rig(attrs);
    submit('f');
    expect(busy('f')).toEqual(IDLE);
    expect(submit('f').defaultPrevented).toBe(false);
  });

  test('a submit the page handled itself is not this router’s to mark', () => {
    const { win, doc, submit, busy } = rig();
    const event = new Event('submit', { cancelable: true });
    event.preventDefault();
    Object.defineProperty(event, 'target', { value: doc.getElementById('f') });
    Object.defineProperty(event, 'submitter', { value: null });
    win.dispatchEvent(event);
    expect(busy('f')).toEqual(IDLE);
    submit('f');
    expect(busy('f')).toEqual(BUSY);
  });
});

describe('a form whose text cannot be remembered', () => {
  test('is sent all the same, once, and given back: remembering never stops a submit', async () => {
    const { doc, calls, answers, submit, busy } = rig();
    const parse = URL.parse;
    // A browser from before `URL.parse` (Chrome 126, Safari 18); and `tab`'s has no storage at all.
    Object.assign(URL, { parse: undefined });
    try {
      const form = doc.getElementById('f') as FakeForm;
      const box = Object.assign(h('input', { name: 'body', type: 'text' }), {
        name: 'body',
        value: 'typed',
        defaultValue: '',
        autocomplete: '',
      });
      form.append(box);
      expect(submit('f').defaultPrevented).toBe(true);
      expect(calls).toEqual(['POST /send soft']);
    } finally {
      Object.assign(URL, { parse });
    }
    answers[0]?.(new Response(null, { status: 204 }));
    await settle();
    expect(busy('f')).toEqual(IDLE);
  });
});

describe('a refusal answered in place, twice', () => {
  test('the address stays the page’s, never the action’s, and the text comes back each time', async () => {
    const box = (value = '') =>
      Object.assign(h('input', { name: 'body', type: 'text' }), {
        name: 'body',
        value,
        defaultValue: '',
        autocomplete: '',
      });
    const drawn = (value = ''): FakeForm =>
      h('form', { id: 'f', method: 'post', action: '/send' }, [box(value)]) as FakeForm;
    const scoped = { scope: 'member:1' };
    let refusals = 0;
    const { win, doc } = tab(
      {
        '/send': () =>
          htmlAnswer(`refused:${++refusals}`, page('Refused', scoped, [drawn()]), { status: 422 }),
      },
      page('A', scoped, [drawn('typed')]),
    );
    const held = new Map<string, string>();
    Object.assign(win, {
      sessionStorage: {
        getItem: (key: string) => held.get(key) ?? null,
        setItem: (key: string, value: string) => held.set(key, value),
        removeItem: (key: string) => held.delete(key),
      },
    });
    for (const refusal of [1, 2]) {
      fire(win, 'submit', doc.getElementById('f'), { submitter: null });
      await settle();
      expect([refusal, refusals, win.location.href]).toEqual([
        refusal,
        refusal,
        'https://app.test/a',
      ]);
      const [shown] = (doc.getElementById('f') as FakeForm).elements;
      expect([refusal, (shown as unknown as { value: string }).value]).toEqual([refusal, 'typed']);
    }
  });
});
