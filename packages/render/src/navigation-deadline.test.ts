// A navigation whose answer never arrives is given up at `NAVIGATION_TIMEOUT_MS`: its request is
// aborted, it fails the way a network failure does (a GET is the browser's, a POST is reported),
// and the router is free again — a hung refresh used to make every later refresh yield to it.
import { afterEach, describe, expect, test } from 'bun:test';
import { UltimateError } from '@ultimat3/core';
import {
  click,
  currentRouter,
  fire,
  type Handler,
  page,
  stopRouter,
  tab,
} from './navigation-controller-fixture';
import { NAVIGATION_TIMEOUT_MS, withinDeadline } from './navigation-deadline';
import { h, htmlAnswer, settle } from './navigation-dom-fixture';
import { NAVIGATED_EVENT, NAVIGATION_ERROR_EVENT } from './navigation-rules';

afterEach(stopRouter);

/** A fetch that never answers, recording the signal it was handed. */
const hung = (signals: (AbortSignal | undefined)[]): Handler => {
  return (init) => {
    signals.push(init?.signal ?? undefined);
    return new Promise<Response>(() => {});
  };
};

/** Deadline timers are held for the test to fire; every other timer runs as it would. */
function heldDeadlines(win: { setTimeout: (fn: () => void, ms?: number) => number }) {
  const due: (() => void)[] = [];
  const real = win.setTimeout.bind(win);
  win.setTimeout = (fn: () => void, ms?: number): number => {
    if (ms !== NAVIGATION_TIMEOUT_MS) return real(fn, ms);
    due.push(fn);
    return -1;
  };
  return {
    pending: (): number => due.length,
    /** The oldest `count` of them, or all. */
    expire: (count = due.length): void => {
      for (const fn of due.splice(0, count)) fn();
    },
  };
}

describe('the navigation deadline', () => {
  test('a GET that never answers is aborted at the deadline and loaded by the browser', async () => {
    const signals: (AbortSignal | undefined)[] = [];
    const { win } = tab({ '/slow': hung(signals) });
    const deadline = heldDeadlines(win);
    click(win, 'to-slow');
    await settle();
    expect(win.assigned).toEqual([]);
    expect(deadline.pending()).toBe(1);
    deadline.expire();
    await settle();
    expect(signals[0]?.aborted).toBe(true);
    expect(win.assigned).toEqual(['https://app.test/slow']);
  });

  test('a hung PREFETCH the click reuses is bounded too, though it was fetched with no signal', async () => {
    const { win, calls } = tab({ '/slow': hung([]) });
    const deadline = heldDeadlines(win);
    currentRouter()?.prefetch('https://app.test/slow');
    click(win, 'to-slow');
    await settle();
    expect(calls).toHaveLength(1);
    deadline.expire();
    await settle();
    expect(win.assigned).toEqual(['https://app.test/slow']);
  });

  test('a POST that never answers is reported as a failed navigation, never dropped', async () => {
    const { win, doc } = tab({ '/b': hung([]) });
    const deadline = heldDeadlines(win);
    const reasons: unknown[] = [];
    doc.addEventListener(NAVIGATION_ERROR_EVENT, (event) => {
      reasons.push((event as CustomEvent<{ reason: string }>).detail.reason);
      event.preventDefault();
    });
    void currentRouter()?.navigate('https://app.test/b', { method: 'POST', body: new FormData() });
    await settle();
    deadline.expire();
    await settle();
    expect(reasons).toHaveLength(1);
  });

  test('a refresh that never answers fails quietly and frees the router: the next one fetches', async () => {
    let asked = 0;
    const { win, calls } = tab({
      '/a': (init) => {
        asked += 1;
        return asked === 1 ? hung([])(init) : htmlAnswer('page:A2', page('A2'));
      },
    });
    const deadline = heldDeadlines(win);
    const first = currentRouter()?.refresh();
    await settle();
    deadline.expire();
    await settle();
    // Quietly: never a reload under the reader. Its caller hears that it failed.
    expect(win.assigned).toEqual([]);
    expect(await first).toBe('failed');
    await currentRouter()?.refresh();
    await settle();
    expect(calls.filter((call) => call.startsWith('GET /a'))).toHaveLength(2);
  });

  test('an answer in time clears its deadline', async () => {
    const { win, doc } = tab({ '/b': () => htmlAnswer('page:B', page('B')) });
    const cleared: number[] = [];
    const real = win.clearTimeout.bind(win);
    win.clearTimeout = (id: number | undefined): void => {
      if (id !== undefined) cleared.push(id);
      real(id);
    };
    const deadline = heldDeadlines(win);
    click(win, 'to-b');
    await settle();
    expect(doc.title).toBe('B');
    expect(deadline.pending()).toBe(1);
    expect(cleared).toContain(-1);
  });
});

describe('a page script that never answers', () => {
  const real = globalThis.setTimeout;
  afterEach(() => {
    globalThis.setTimeout = real;
  });
  const stalled = (title: string) =>
    page(title, {}, [h('script', { src: '/stalled.js' }), h('script', {}, 'needsBoot()')]);

  test('a GET is loaded by the browser, and nothing ran without it', async () => {
    const { win, doc } = tab({ '/b': () => htmlAnswer('page:B', stalled('B')) });
    const deadline = heldDeadlines(globalThis);
    click(win, 'to-b');
    await settle();
    expect(doc.title).toBe('B');
    expect(win.assigned).toEqual([]);
    deadline.expire();
    await settle();
    expect(win.assigned).toEqual(['https://app.test/b']);
    expect(doc.ran).not.toContain('needsBoot()');
  });

  test('a POST is reported, never sent again', async () => {
    const { win, doc, calls } = tab({ '/b': () => htmlAnswer('page:Sent', stalled('Sent')) });
    const deadline = heldDeadlines(globalThis);
    const reasons: unknown[] = [];
    doc.addEventListener(NAVIGATION_ERROR_EVENT, (event) => {
      reasons.push((event as CustomEvent<{ reason: string }>).detail.reason);
      event.preventDefault();
    });
    void currentRouter()?.navigate('https://app.test/b', { method: 'POST', body: new FormData() });
    await settle();
    deadline.expire();
    await settle();
    expect(reasons).toEqual(['the answer could not be shown']);
    expect(calls).toEqual(['POST /b soft']);
    expect(win.assigned).toEqual([]);
  });

  test('a modal the visitor closed meanwhile stays closed; one still open is loaded as its page', async () => {
    for (const closes of [true, false]) {
      const modal = stalled('M');
      modal.head.append(h('meta', { name: 'ultimate-presentation', content: 'modal' }));
      const routes = { '/slow': () => htmlAnswer('modal:M', modal) };
      const { win, doc } = tab(routes, page('A'));
      const deadline = heldDeadlines(globalThis);
      click(win, 'to-slow');
      await settle();
      const dialog = doc.querySelector('dialog');
      expect(dialog).not.toBeNull();
      if (closes) fire(dialog as unknown as EventTarget, 'cancel', dialog);
      await settle();
      expect(doc.querySelector('dialog') === null).toBe(closes);
      deadline.expire();
      await settle();
      expect(win.assigned).toEqual(closes ? [] : ['https://app.test/slow']);
      globalThis.setTimeout = real;
      stopRouter();
    }
  });

  test('a visitor who went on to another page is left there', async () => {
    const { win, doc } = tab({
      '/b': () => htmlAnswer('page:B', stalled('B')),
      '/c': () => htmlAnswer('page:C', page('C')),
    });
    const deadline = heldDeadlines(globalThis);
    click(win, 'to-b');
    await settle();
    click(win, 'to-c');
    await settle();
    deadline.expire();
    await settle();
    expect(doc.title).toBe('C');
    expect(win.assigned).toEqual([]);
  });
});

describe('two navigations at once: a page whose scripts are still loading, and a newer one', () => {
  const real = globalThis.setTimeout;
  afterEach(() => {
    globalThis.setTimeout = real;
  });
  /** `/b`: a slow script in its head, and what follows it there and in its body. */
  const slowPage = () => {
    const doc = page('B', {}, [h('script', { src: '/third.js' }), h('script', {}, 'needsBoot()')]);
    doc.head.append(h('script', { src: '/stalled.js' }), h('script', { src: '/second.js' }));
    return doc;
  };
  const AFTER = ['/second.js', '/third.js', 'needsBoot()'];
  /** A tab on `/b`, its slow script on the way, and `answer`: that script's own arrival. */
  const onSlowPage = async (routes: Record<string, Handler>) => {
    const deadline = heldDeadlines(globalThis);
    const opened = tab({ '/b': () => htmlAnswer('page:B', slowPage()), ...routes });
    // The deadline this test holds is the script's: a request keeps its own.
    opened.win.setTimeout = (fn, ms) => real(fn, ms) as unknown as number;
    const landed: string[] = [];
    opened.doc.addEventListener(NAVIGATED_EVENT, (event) => {
      landed.push(new URL((event as CustomEvent<{ url: string }>).detail.url).pathname);
    });
    click(opened.win, 'to-b');
    await settle();
    expect(opened.doc.title).toBe('B');
    const slow = opened.doc.head.querySelector('script[src="/stalled.js"]');
    const answer = async (): Promise<void> => {
      (slow as unknown as { onload?: () => void }).onload?.();
      await settle();
    };
    return { ...opened, deadline, landed, answer };
  };
  const ranOf = (doc: { ran: string[] }) => doc.ran.filter((one) => AFTER.includes(one));

  test('the newer one landed: nothing more of the older page runs, and its landing is not told', async () => {
    const withSecond = page('C');
    withSecond.head.append(h('script', { src: '/second.js' }));
    const { win, doc, landed, answer } = await onSlowPage({
      '/c': () => htmlAnswer('page:C', page('C')),
      '/slow': () => htmlAnswer('page:D', withSecond),
    });
    click(win, 'to-c');
    await settle();
    expect(doc.title).toBe('C');
    await answer();
    expect(ranOf(doc)).toEqual([]);
    expect(landed).toEqual(['/c']);
    // Never placed, so never counted as run: the page that names it next still gets it.
    click(win, 'to-slow');
    await settle();
    expect(ranOf(doc)).toEqual(['/second.js']);
  });

  test('the newer one stayed (a 204): the page on screen gets the rest of its scripts', async () => {
    const { win, doc, landed, answer } = await onSlowPage({
      '/c': () => new Response(null, { status: 204 }),
    });
    click(win, 'to-c');
    await settle();
    await answer();
    expect(ranOf(doc)).toEqual(AFTER);
    expect(landed).toEqual(['/b']);
  });

  test('the newer one stayed, and the script never answers: the page on screen is loaded for real', async () => {
    const { win, doc, deadline } = await onSlowPage({
      '/c': () => new Response(null, { status: 204 }),
    });
    click(win, 'to-c');
    await settle();
    deadline.expire();
    await settle();
    expect(win.assigned).toEqual(['https://app.test/b']);
    expect(ranOf(doc)).toEqual([]);
  });

  test.each([
    ['stays', () => new Response(null, { status: 204 }), ['https://app.test/b']],
    ['lands', () => htmlAnswer('page:C', page('C')), []],
  ] as const)(
    'given up while the newer one is on its way, which then %s',
    async (_then, answerOf, assigned) => {
      let release = (): void => {};
      const held = new Promise<Response>((resolve) => {
        release = () => resolve(answerOf());
      });
      const { win, deadline } = await onSlowPage({ '/c': () => held });
      click(win, 'to-c');
      await settle();
      deadline.expire();
      await settle();
      // The visitor's own click is not taken over by the page they are leaving.
      expect(win.assigned).toEqual([]);
      release();
      await settle();
      expect(win.assigned).toEqual([...assigned]);
    },
  );

  test('a tab the browser is already loading elsewhere is left to it', async () => {
    const { win, deadline } = await onSlowPage({
      '/c': () =>
        htmlAnswer('page:skew', page('Refused'), {
          status: 409,
          headers: { 'x-ultimate-build': 'b9' },
        }),
    });
    click(win, 'to-c');
    await settle();
    expect(win.assigned).toEqual(['https://app.test/c']);
    deadline.expire();
    await settle();
    expect(win.assigned).toEqual(['https://app.test/c']);
  });

  test('a tab handed to the browser for what turns out a download gets the rest of its scripts', async () => {
    const { win, doc, answer } = await onSlowPage({
      // A route the router does not show: the browser asks for it, and saves what it answers.
      '/c': () => new Response(null, { status: 204, headers: { 'x-ultimate-location': '/c' } }),
    });
    click(win, 'to-c');
    await settle();
    expect(win.assigned).toEqual(['https://app.test/c']);
    await answer();
    expect(ranOf(doc)).toEqual(AFTER);
  });

  test('a stopped router places no more of them, and tells no landing', async () => {
    const { doc, landed, answer } = await onSlowPage({});
    currentRouter()?.stop();
    await answer();
    expect([ranOf(doc), landed]).toEqual([[], []]);
  });

  test('a modal closed while its scripts load places no more of them', async () => {
    const asModal = slowPage();
    asModal.head.append(h('meta', { name: 'ultimate-presentation', content: 'modal' }));
    const { win, doc } = tab({ '/b': () => htmlAnswer('modal:B', asModal) });
    click(win, 'to-b');
    await settle();
    const dialog = doc.querySelector('dialog');
    const slow = doc.head.querySelector('script[src="/stalled.js"]');
    fire(dialog as unknown as EventTarget, 'cancel', dialog);
    await settle();
    expect(doc.querySelector('dialog')).toBeNull();
    const before = [...doc.ran];
    (slow as unknown as { onload?: () => void }).onload?.();
    await settle();
    expect(doc.ran).toEqual(before);
    expect(doc.head.querySelector('script[src="/second.js"]')).toBeNull();
  });
});

test.each([
  ['gives up on the script', 1],
  ['gets the script too', 0],
])('a modal closed and opened again is its own: the first one %s', async (_first, expired) => {
  const real = globalThis.setTimeout;
  const deadline = heldDeadlines(globalThis);
  try {
    const modal = () =>
      page('M', {}, [h('script', { src: '/stalled.js' }), h('script', {}, 'needsBoot()')]);
    const { win, doc } = tab({
      '/b': () => {
        const answer = modal();
        answer.head.append(h('meta', { name: 'ultimate-presentation', content: 'modal' }));
        return htmlAnswer('modal:M', answer);
      },
    });
    win.setTimeout = (fn, ms) => real(fn, ms) as unknown as number;
    let told = 0;
    doc.addEventListener(NAVIGATED_EVENT, () => {
      told += 1;
    });
    click(win, 'to-b');
    await settle();
    const slow = doc.querySelector('dialog')?.querySelector('script[src="/stalled.js"]');
    fire(
      doc.querySelector('dialog') as unknown as EventTarget,
      'cancel',
      doc.querySelector('dialog'),
    );
    await settle();
    expect(doc.querySelector('dialog')).toBeNull();
    click(win, 'to-b');
    await settle();
    expect(deadline.pending()).toBe(2);
    deadline.expire(expired);
    await settle();
    expect(told).toBe(0);
    // The script comes after all: the modal on screen starts, and nothing loads over it.
    (slow as unknown as { onload?: () => void }).onload?.();
    await settle();
    expect(doc.ran).toContain('needsBoot()');
    expect(doc.querySelector('dialog')).not.toBeNull();
    expect([told, win.assigned]).toEqual([1, []]);
  } finally {
    globalThis.setTimeout = real;
  }
});

describe('withinDeadline', () => {
  test('an ask that throws before its promise rejects through the race and clears the deadline', async () => {
    const armed: number[] = [];
    const cleared: (number | undefined)[] = [];
    const win = {
      setTimeout: (() => {
        armed.push(7);
        return 7;
      }) as unknown as Window['setTimeout'],
      clearTimeout: (id: number | undefined): void => {
        cleared.push(id);
      },
    };
    const thrown = new UltimateError({ code: 'X_INVARIANT', cause: 'probe', fix: 'x verify' });
    const outcome = await withinDeadline(win, new AbortController().signal, () => {
      throw thrown;
    }).then(
      () => 'resolved',
      (error: unknown) => error,
    );
    expect(outcome).toBe(thrown);
    // Armed and then cleared: a timer left behind would reject `expired` with nobody listening.
    expect(armed).toEqual([7]);
    expect(cleared).toEqual([7]);
  });
});
