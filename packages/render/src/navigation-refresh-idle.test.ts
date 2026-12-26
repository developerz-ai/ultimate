// `scheduleRefresh()` on the real router: an answer slower than the progress mark lands, and the
// page asks once per change. Each part passed its own tests while the two together never landed a
// slow answer (#1997): the mark the router set for the refresh was the hold the scheduler read.
import { afterEach, describe, expect, test } from 'bun:test';
import { click, currentRouter, page, stopRouter, tab } from './navigation-controller-fixture';
import { h, htmlAnswer, settle } from './navigation-dom-fixture';
import { NAVIGATING_ATTRIBUTE, NAVIGATION_PROGRESS_DELAY_MS } from './navigation-rules';
import {
  type IdleWindow,
  QUIET_MS,
  RETRY_JITTER_MS,
  RETRY_MS,
  refreshIdleOn,
} from './refresh-idle';

afterEach(stopRouter);

const SLOW = NAVIGATION_PROGRESS_DELAY_MS * 2;

const field = () => [h('input', { id: 'q', name: 'q' })];

/** A tab on `/a` whose answers wait to be let go, in the order they were asked for. */
function slowTab() {
  const waiting: { readonly path: string; readonly go: () => void; readonly fail: () => void }[] =
    [];
  let version = 0;
  const nextVersion = (): string => {
    version += 1;
    return `A${version}`;
  };
  const later = (path: string, title: () => string) => () =>
    new Promise<Response>((resolve) => {
      waiting.push({
        path,
        go: () => {
          const said = title();
          resolve(htmlAnswer(`page:${said}`, page(said, {}, field())));
        },
        fail: () => resolve(new Response('', { status: 503 })),
      });
    });
  const { win, doc, calls } = tab(
    { '/a': later('/a', nextVersion), '/slow': later('/slow', () => 'Slow') },
    page('A', {}, field()),
  );
  const release = async (path: string, how: 'go' | 'fail'): Promise<void> => {
    const at = waiting.findIndex((one) => one.path === path);
    expect(at).toBeGreaterThanOrEqual(0);
    waiting.splice(at, 1)[0]?.[how]();
    await settle();
  };
  const timers = win.holdTimers();
  let now = 0;
  const idle = {
    document: doc,
    get __xNavigation() {
      return currentRouter();
    },
    addEventListener: () => undefined,
    getSelection: () => null,
    setTimeout: (fn: () => void, ms: number) => win.setTimeout(fn, ms),
    clearTimeout: (id: number | undefined) => win.clearTimeout(id),
  } as unknown as IdleWindow;
  return {
    win,
    doc,
    calls,
    schedule: refreshIdleOn(idle, { monotonic: () => now }),
    marked: () => doc.documentElement.hasAttribute(NAVIGATING_ATTRIBUTE),
    async pass(ms: number): Promise<void> {
      now += ms;
      timers.advance(ms);
      await settle();
    },
    /** The oldest answer still waiting for `path`. */
    answer: (path: string) => release(path, 'go'),
    /** The same one, as an offline service worker answers it. */
    refuse: (path: string) => release(path, 'fail'),
  };
}

describe('scheduleRefresh() over the router', () => {
  test('an answer slower than the progress mark lands, and shows no progress', async () => {
    const { doc, schedule, pass, answer, marked } = slowTab();
    schedule();
    await pass(SLOW);
    expect(marked()).toBe(false);
    await answer('/a');
    expect(doc.title).toBe('A1');
  });

  test('a page whose every answer is slow asks once per change, not once a second', async () => {
    const { doc, calls, schedule, pass, answer } = slowTab();
    for (const change of [1, 2, 3]) {
      schedule();
      await pass(SLOW);
      await answer('/a');
      await pass(QUIET_MS * 10);
      expect({ title: doc.title, asked: calls.length }).toEqual({
        title: `A${change}`,
        asked: change,
      });
    }
  });

  test.each([
    ['before', 0],
    ['after', SLOW],
  ])(
    "a change %s the mark of the visitor's own navigation waits for it, and is then paid",
    async (_when, since) => {
      const { win, doc, calls, schedule, pass, answer, marked } = slowTab();
      click(win, 'to-slow');
      await pass(since);
      schedule();
      await pass(SLOW);
      expect(marked()).toBe(true);
      expect(calls).toEqual(['GET /slow soft']);
      await answer('/slow');
      expect({ title: doc.title, marked: marked() }).toEqual({ title: 'Slow', marked: false });
      await pass(QUIET_MS);
      expect(calls).toEqual(['GET /slow soft', 'GET /slow refresh']);
    },
  );

  test('a navigation the visitor starts while a refresh is out wins, with its own mark', async () => {
    const { win, doc, schedule, pass, answer, marked } = slowTab();
    schedule();
    await pass(SLOW);
    click(win, 'to-slow');
    await pass(NAVIGATION_PROGRESS_DELAY_MS - 1);
    expect(marked()).toBe(false);
    await pass(1);
    expect(marked()).toBe(true);
    await answer('/a');
    expect(doc.title).toBe('A');
    await answer('/slow');
    expect({ title: doc.title, marked: marked() }).toEqual({ title: 'Slow', marked: false });
  });

  test('a visitor who starts typing refuses the answer, and is asked for nothing until done', async () => {
    const { doc, calls, schedule, pass, answer } = slowTab();
    schedule();
    await pass(SLOW);
    doc.getElementById('q')?.focus();
    await answer('/a');
    await pass(QUIET_MS * 30);
    expect({ title: doc.title, asked: calls.length }).toEqual({ title: 'A', asked: 1 });
    doc.activeElement = null;
    await pass(QUIET_MS);
    await answer('/a');
    expect({ title: doc.title, asked: calls.length }).toEqual({ title: 'A2', asked: 2 });
  });

  test('an answer that failed changes nothing on the page, and is asked for again until it lands', async () => {
    const { win, doc, calls, schedule, pass, answer, refuse } = slowTab();
    const before = doc.body;
    schedule();
    await refuse('/a');
    await pass(RETRY_MS + RETRY_JITTER_MS);
    await refuse('/a');
    expect({ same: doc.body === before, title: doc.title, loaded: win.assigned }).toEqual({
      same: true,
      title: 'A',
      loaded: [],
    });
    expect(calls).toEqual(['GET /a refresh', 'GET /a refresh']);
    await pass(RETRY_MS + RETRY_JITTER_MS);
    await answer('/a');
    expect(doc.title).toBe('A1');
    await pass(2 * (RETRY_MS + RETRY_JITTER_MS));
    expect(calls).toHaveLength(3);
  });

  test('a refresh() the page asks for itself still shows progress', async () => {
    const { doc, pass, answer, marked } = slowTab();
    const ran = currentRouter()?.refresh();
    await pass(SLOW);
    expect(marked()).toBe(true);
    await answer('/a');
    expect(await ran).toBe(true);
    expect({ title: doc.title, marked: marked() }).toEqual({ title: 'A1', marked: false });
  });
});
