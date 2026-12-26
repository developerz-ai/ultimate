// One tab for `/_x/refresh.js` to run in: a stub window with a clock, streams, timers and a page of
// its own, and the script's text executed in it. `dev-refresh-script.test.ts` drives it.

import { expect } from 'bun:test';
import { refreshScript } from './dev-refresh-script';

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
  disabled?: boolean;
  isConnected: boolean;
  parentNode?: Home;
  click(): void;
}

/** What the bar is put in: the page's body, or a dialog open over it. */
export class Home {
  readonly nodes: Node[] = [];
  constructor(readonly dialog = true) {}
  readonly closest = (what: string): Home | null =>
    this.dialog && what === 'dialog:modal' ? this : null;
  readonly append = (made: Node): void => {
    const from = made.parentNode?.nodes;
    from?.splice(from.indexOf(made), 1);
    made.isConnected = true;
    made.parentNode = this;
    this.nodes.push(made);
  };
}

/** One tab. `kept` is its `sessionStorage`, handed to the tab a reload makes. */
export function tab(
  options: {
    readonly hidden?: boolean;
    readonly kept?: Map<string, string>;
    /** The browser keeps no site data: each use of `sessionStorage` throws. */
    readonly storage?: 'blocked';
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
  const body = new Home(false);
  /** The dialogs open over it, in the order they were opened: the last one alone takes a click. */
  const dialogs: Home[] = [];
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
      get lastChild(): Node | undefined {
        return made.children.at(-1);
      },
      // As a browser has it: a disabled button hears no click.
      click: () => {
        if (made.disabled !== true) doors.fire('click');
      },
    };
    return made;
  };
  const document = {
    hidden: options.hidden === true,
    currentScript: { dataset: { generation: 'boot.1' } },
    addEventListener: documentDoors.addEventListener,
    createElement: node,
    elementFromPoint: () => dialogs.at(-1) ?? body,
    // In the order of the page, which need not be the order they were opened in.
    querySelectorAll: () => dialogs.toReversed(),
    body,
  };
  const blocked = (): never => {
    throw new DOMException('Access is denied for this document.', 'SecurityError');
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
    sessionStorage:
      options.storage === 'blocked'
        ? { getItem: blocked, setItem: blocked }
        : {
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
    body: body.nodes,
    dialogs,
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
    /** The browser's two events around a key: `edit` is what the key does to the field. */
    type(
      field: Record<string, unknown>,
      event: Record<string, unknown> = {},
      edit?: Readonly<Record<string, unknown>>,
    ): void {
      const said = { isTrusted: true, inputType: 'insertText', composedPath: () => [field] };
      if (edit !== undefined) page.fire('beforeinput', { ...said, ...event });
      Object.assign(field, edit);
      page.fire('input', { ...said, ...event });
    },
  };
}

/** What `changed` awaits before it reloads. */
export const settled = async (): Promise<void> => {
  for (let turn = 0; turn < 8; turn += 1) await Promise.resolve();
};

export const field = (value: string, defaultValue = '') => ({
  value,
  defaultValue,
  isConnected: true,
});
