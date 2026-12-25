// `/_x/refresh.js` executed against a stub window, not read: when a tab refreshes, when it asks
// first, when it waits, and how it behaves while nobody answers. Chrome proves the same on a real
// `x dev` in `dev-refresh.e2e.test.ts`; the clock and the failures are this file's.

import { describe, expect, test } from 'bun:test';
import {
  REFRESH_BEAT_MS,
  REFRESH_EVENTS_PATH,
  REFRESH_SCRIPT_PATH,
  refreshScript,
} from './dev-refresh-script';
import { REFRESH_MESSAGES } from './messages-refresh';

type Listener = (event: Record<string, unknown>) => void;

class Doors {
  readonly #doors = new Map<string, Listener[]>();
  readonly addEventListener = (type: string, listener: Listener): void => {
    this.#doors.set(type, [...(this.#doors.get(type) ?? []), listener]);
  };
  fire(type: string, event: Record<string, unknown> = {}): void {
    for (const listener of this.#doors.get(type) ?? []) listener(event);
  }
}

class FakeStream extends Doors {
  closed = false;
  onerror: () => void = () => undefined;
  constructor(readonly url: string) {
    super();
  }
  close(): void {
    this.closed = true;
  }
  page(generation: string, ready = true): void {
    this.fire('page', { data: JSON.stringify({ generation, ready }) });
  }
}

interface Node {
  textContent: string;
  readonly children: Node[];
  isConnected: boolean;
  click(): void;
}

/** One tab. `kept` is its `sessionStorage`, handed to the tab a reload makes. */
function tab(
  options: {
    readonly hidden?: boolean;
    readonly kept?: Map<string, string>;
    readonly answer?: () => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;
  } = {},
) {
  const streams: FakeStream[] = [];
  const timers = new Map<number, { readonly at: number; readonly run: () => void }>();
  const kept = options.kept ?? new Map<string, string>();
  const asked: string[] = [];
  const page = new Doors();
  const documentDoors = new Doors();
  let now = 1_000;
  let ids = 0;
  let reloads = 0;
  const every: { readonly ms: number; readonly run: () => void }[] = [];
  const body: Node[] = [];
  const node = (): Node => {
    const doors = new Doors();
    const made: Record<string, unknown> & Node = {
      style: {},
      textContent: '',
      children: [],
      isConnected: false,
      setAttribute: () => undefined,
      addEventListener: doors.addEventListener,
      append: (...more: Node[]) => made.children.push(...more),
      get firstChild(): Node | undefined {
        return made.children[0];
      },
      click: () => doors.fire('click'),
    };
    return made;
  };
  const document = {
    hidden: options.hidden === true,
    currentScript: { dataset: { generation: 'boot.1' } },
    addEventListener: documentDoors.addEventListener,
    createElement: node,
    querySelector: () => null,
    body: {
      append: (made: Node) => {
        made.isConnected = true;
        body.push(made);
      },
    },
  };
  const scope: Readonly<Record<string, unknown>> = {
    window: {},
    document,
    location: {
      href: 'http://localhost:3000/posts',
      pathname: '/posts',
      search: '',
      reload: () => {
        reloads += 1;
      },
    },
    sessionStorage: {
      getItem: (key: string) => kept.get(key) ?? null,
      setItem: (key: string, value: string) => kept.set(key, value),
    },
    addEventListener: page.addEventListener,
    EventSource: class extends FakeStream {
      constructor(url: string) {
        super(url);
        streams.push(this);
      }
    },
    fetch: (url: string) => {
      asked.push(url);
      return (
        options.answer?.() ??
        Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve('') })
      );
    },
    Date: { now: () => now },
    setTimeout: (run: () => void, ms: number) => {
      ids += 1;
      timers.set(ids, { at: now + ms, run });
      return ids;
    },
    clearTimeout: (id: number) => timers.delete(id),
    setInterval: (run: () => void, ms: number) => every.push({ ms, run }),
  };
  new Function(...Object.keys(scope), refreshScript())(...Object.values(scope));
  return {
    streams,
    asked,
    kept,
    body,
    document,
    window: page,
    shown: documentDoors,
    reloads: () => reloads,
    stream: (): FakeStream => streams.at(-1) ?? expect.unreachable('no stream was opened'),
    /** Time passes: every timer due by then runs, in order; the intervals run once each step. */
    pass(ms: number): void {
      const until = now + ms;
      while (now < until) {
        now = Math.min(until, now + 500);
        for (const [id, timer] of [...timers]) {
          if (timer.at > now) continue;
          timers.delete(id);
          timer.run();
        }
        for (const beat of every) if (now % beat.ms === 0) beat.run();
      }
    },
    /** The computer slept: the clock moved and nothing ran. */
    sleep(ms: number): void {
      now += ms;
    },
    type(field: Record<string, unknown>, event: Record<string, unknown> = {}): void {
      page.fire('input', {
        isTrusted: true,
        inputType: 'insertText',
        composedPath: () => [field],
        ...event,
      });
    },
  };
}

/** What `changed` awaits before it reloads. */
const settled = async (): Promise<void> => {
  for (let turn = 0; turn < 8; turn += 1) await Promise.resolve();
};

const field = (value: string, defaultValue = '') => ({ value, defaultValue, isConnected: true });

describe('a page from another generation', () => {
  test('refreshes once its own page answers', async () => {
    const at = tab();
    expect(at.stream().url).toBe(REFRESH_EVENTS_PATH);
    at.stream().page('boot.1');
    await settled();
    expect(at.asked).toEqual([]);
    at.stream().page('boot.2');
    await settled();
    expect(at.asked).toEqual(['http://localhost:3000/posts']);
    expect(at.reloads()).toBe(1);
  });

  test('waits while the build is red, and refreshes when it is green', async () => {
    const at = tab();
    at.stream().page('boot.2', false);
    await settled();
    expect(at.reloads()).toBe(0);
    at.stream().page('boot.3', true);
    await settled();
    expect(at.reloads()).toBe(1);
  });

  test('that came back from a cache is not refreshed again for the same generation', async () => {
    const first = tab();
    first.stream().page('boot.2');
    await settled();
    expect(first.reloads()).toBe(1);
    const again = tab({ kept: first.kept });
    again.stream().page('boot.2');
    await settled();
    expect(again.reloads()).toBe(0);
    again.stream().page('boot.3');
    await settled();
    expect(again.reloads()).toBe(1);
  });
});

describe('a page the save broke', () => {
  const broken = (html: string) => () =>
    Promise.resolve({ ok: false, status: 500, text: () => Promise.resolve(html) });

  test('stays, says the status, and refreshes after the repair', async () => {
    let answer = broken('<h1>X_INTERNAL</h1>');
    const at = tab({ answer: () => answer() });
    at.stream().page('boot.2');
    await settled();
    expect(at.reloads()).toBe(0);
    expect(at.body[0]?.children[0]?.textContent).toContain('answers 500');

    answer = () => Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve('') });
    at.stream().page('boot.3');
    await settled();
    expect(at.reloads()).toBe(1);
  });

  test('is shown when it can refresh itself: a page whose own status is not 200', async () => {
    const at = tab({ answer: broken(`<script defer src="${REFRESH_SCRIPT_PATH}"></script>`) });
    at.stream().page('boot.2');
    await settled();
    expect(at.reloads()).toBe(1);
  });

  test('a server that went away before it answered is asked again', async () => {
    let up = false;
    const at = tab({
      answer: () =>
        up
          ? Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve('') })
          : Promise.reject(new TypeError('Failed to fetch')),
    });
    at.stream().page('boot.2');
    await settled();
    expect(at.reloads()).toBe(0);
    up = true;
    at.stream().page('boot.2');
    await settled();
    expect(at.reloads()).toBe(1);
  });
});

describe('typed text', () => {
  test('waits for a click', async () => {
    const at = tab();
    at.type(field('half a sentence'));
    at.stream().page('boot.2');
    await settled();
    expect(at.reloads()).toBe(0);
    expect(at.asked).toEqual([]);
    const [bar] = at.body;
    expect(bar?.children[0]?.textContent).toBe(REFRESH_MESSAGES['cli.dev.refresh.typed']);
    bar?.children[1]?.click();
    expect(at.reloads()).toBe(1);
  });

  test('typed while the page was being asked for counts too', async () => {
    const at = tab();
    at.stream().page('boot.2');
    at.type(field('fast'));
    await settled();
    expect(at.reloads()).toBe(0);
    expect(at.body).toHaveLength(1);
  });

  test('sent, cleared, put back, gone from the page, or set by a script: nothing to lose', async () => {
    const at = tab();
    at.type(field(''));
    at.type(field('as served', 'as served'));
    at.type({ ...field('removed'), isConnected: false });
    at.type(field('by a script'), { isTrusted: false });
    at.type(field('a ticked box'), { inputType: undefined });
    at.stream().page('boot.2');
    await settled();
    expect(at.reloads()).toBe(1);
  });

  test('an editable element is read by its text', async () => {
    const at = tab();
    at.type({ isContentEditable: true, textContent: 'a draft', isConnected: true });
    at.stream().page('boot.2');
    await settled();
    expect(at.reloads()).toBe(0);
  });
});

describe('the stream', () => {
  test('a server that is gone is asked twice a second for a minute, then every five', () => {
    const at = tab();
    const fail = (): void => {
      const stream = at.stream();
      stream.onerror();
      expect(stream.closed).toBe(true);
    };
    fail();
    for (let tries = 0; tries < 118; tries += 1) {
      at.pass(500);
      fail();
    }
    expect(at.streams).toHaveLength(119);
    at.pass(500);
    fail();
    at.pass(4_500);
    expect(at.streams).toHaveLength(120);
    at.pass(500);
    expect(at.streams).toHaveLength(121);
  });

  test('a stream nobody closed and nobody speaks on is opened again: a laptop woke up', () => {
    const at = tab();
    at.stream().page('boot.1');
    at.pass(REFRESH_BEAT_MS);
    at.stream().fire('beat');
    expect(at.streams).toHaveLength(1);
    at.sleep(3_600_000);
    at.pass(REFRESH_BEAT_MS);
    expect(at.streams).toHaveLength(2);
    expect(at.streams[0]?.closed).toBe(true);
  });

  test('a hidden tab holds none until it is shown', () => {
    const at = tab({ hidden: true });
    at.pass(60_000);
    expect(at.streams).toEqual([]);
    at.document.hidden = false;
    at.shown.fire('visibilitychange');
    expect(at.streams).toHaveLength(1);
  });

  test('a tab told to rest gives its connection back; a visible one asks again later', () => {
    const at = tab();
    at.stream().fire('rest');
    expect(at.stream().closed).toBe(true);
    at.pass(2_500);
    expect(at.streams).toHaveLength(1);
    at.pass(500);
    expect(at.streams).toHaveLength(2);

    at.document.hidden = true;
    at.stream().fire('rest');
    at.pass(60_000);
    expect(at.streams).toHaveLength(2);
    at.document.hidden = false;
    at.shown.fire('visibilitychange');
    expect(at.streams).toHaveLength(3);
  });

  test('a page that was left closes it, and one brought back by the Back button opens it', () => {
    const at = tab();
    at.window.fire('pagehide');
    expect(at.stream().closed).toBe(true);
    at.window.fire('pageshow', { persisted: false });
    expect(at.streams).toHaveLength(1);
    at.window.fire('pageshow', { persisted: true });
    expect(at.streams).toHaveLength(2);
  });
});
