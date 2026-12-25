// Whose 2xx is it? The app's means the write was saved; a proxy's, a sign-in wall's or a maintenance
// page's means nobody of ours has seen it, and taking it for the app's threw the whole queue away. The
// network is played as a browser shows it: redirects followed, and the address that answered on it.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { memoryLocalStore } from './local-store-idb';
import type { RefusalKeeper } from './outbox-slot';
import { REPLAYED } from './outbox-verdict';
import { localOutbox, type PageOutbox } from './page-outbox';

const BUILD = 'x-ultimate-build';
const to = (location: string, status = 302): Response =>
  new Response(null, { status, headers: { location } });
const page = (body = '<h1>hello</h1>'): Response =>
  new Response(body, { headers: { 'content-type': 'text/html' } });
const problem = (status: number, code: string): Response =>
  Response.json({ code, status, cause: 'c', fix: 'x' }, { status, headers: { [BUILD]: 'b1' } });

/** The answer as a gateway that lets no header it does not know through hands it on. */
const stripped = async (response: Response): Promise<Response> =>
  new Response(response.status === 204 ? null : await response.text(), {
    status: response.status,
    headers: { 'content-type': response.headers.get('content-type') ?? 'text/plain' },
  });

const ORIGIN = 'https://app.test';
const realFetch = globalThis.fetch;
/** What each run of the action wrote: a text twice is a write made twice. */
let saved: string[];
/** The keys the app has run a write under. */
let ran: Set<string>;
/** Requests that left the page. */
let asked: number;
/** What stands between the page and the app. */
let gateway: (request: Request, app: (request: Request) => Promise<Response>) => Promise<Response>;
/** What the app's action answers with once it has saved. */
let output: () => Response;

/** A browser's `fetch`: a `302` is followed with a GET, a `307` with the request as it was. */
async function network(input: string, init: RequestInit): Promise<Response> {
  asked += 1;
  let url = new URL(input, ORIGIN);
  let sent: RequestInit = init;
  for (let hop = 0; ; hop += 1) {
    const response = await gateway(new Request(url, sent), app);
    const location = response.headers.get('location');
    if (location === null) {
      const read = { url: { value: url.href }, redirected: { value: hop > 0 } };
      return Object.defineProperties(response, read);
    }
    url = new URL(location, url);
    if (response.status === 302) sent = { method: 'GET' };
  }
}

/**
 * As `@ultimat3/action` answers, 25.0.0 to today: a body it cannot read is refused by code, and a write
 * is run once per key. One that comes with no key is run each time it comes.
 */
async function app(request: Request): Promise<Response> {
  if (request.method === 'GET') return page();
  let input: { readonly text: string };
  try {
    input = (await request.json()) as typeof input;
  } catch {
    return problem(422, 'X_BODY_INVALID');
  }
  const key = request.headers.get('idempotency-key');
  const known = key !== null && ran.has(key);
  if (!known) saved.push(input.text);
  if (key !== null) ran.add(key);
  const answer = output();
  if (answer.headers.get(REPLAYED) !== null) answer.headers.set(REPLAYED, known ? '1' : '0');
  return answer;
}

/** In front of whatever stands there: a body that is not JSON never gets past it. */
function behindFirewall(blocks: () => Response): void {
  const inner = gateway;
  gateway = async (request, next) =>
    (await request.clone().text()) === '{' ? blocks() : inner(request, next);
}

const keyed = (): Response =>
  Response.json({ ok: true }, { headers: { [BUILD]: 'b1', [REPLAYED]: '0' } });

beforeEach(() => {
  saved = [];
  ran = new Set();
  asked = 0;
  output = keyed;
  gateway = (request, next) => next(request);
  globalThis.fetch = network as unknown as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  for (const key of ['ultimate.client', 'ultimate.outbox-locks']) {
    Reflect.deleteProperty(globalThis, Symbol.for(key));
  }
});

async function queue(count: number, send?: () => Promise<unknown>) {
  const warned: string[] = [];
  const outbox = localOutbox({
    local: memoryLocalStore(),
    principal: () => 'u1',
    overlays: () => undefined,
    warn: (error) => warned.push(`${error.code} ${String(error.meta?.['failure'])}`),
    send,
  }) as PageOutbox & RefusalKeeper;
  for (let n = 1; n <= count; n += 1) {
    await outbox.enqueue({ key: `k${n}`, name: 'addNote', input: { text: `n${n}` } });
  }
  return { outbox, warned };
}

describe("the app's own answer, whatever reaches the page of it: the write is saved and leaves", () => {
  const OURS: readonly (readonly [string, () => void])[] = [
    ['as the server sends it', () => undefined],
    ['through a proxy that strips the headers it does not know', () => strip()],
    [
      'from an API on another origin that does not expose them',
      () => {
        gateway = async (request, next) => {
          const { origin, pathname } = new URL(request.url);
          return origin === ORIGIN
            ? to(`https://api.test${pathname}`, 307)
            : stripped(await next(request));
        };
      },
    ],
    [
      'made again by a service worker, body and status only',
      () => {
        gateway = async (request, next) => {
          const response = await next(request);
          return new Response(response.body, { status: response.status });
        };
      },
    ],
    [
      'of an action that takes no key',
      () => {
        output = () => Response.json({ ok: true }, { headers: { [BUILD]: 'b1' } });
      },
    ],
    [
      'of an action that answers nothing',
      () => {
        output = () => new Response(null, { status: 204, headers: { [REPLAYED]: '0' } });
      },
    ],
    [
      'of an action that answers nothing, its headers stripped',
      () => {
        strip();
        output = () => new Response(null, { status: 204, headers: { [REPLAYED]: '0' } });
      },
    ],
    [
      'with a body nobody can read, and the outcome of the key on it',
      () => {
        output = () => new Response('{"ok":tr', { headers: { [REPLAYED]: '0' } });
      },
    ],
  ];
  const strip = (): void => {
    gateway = async (request, next) => stripped(await next(request));
  };

  for (const [what, stand] of OURS) {
    test(what, async () => {
      stand();
      const { outbox, warned } = await queue(3);
      await outbox.replay();
      expect(saved).toEqual(['n1', 'n2', 'n3']);
      expect([outbox.size, outbox.refused().length]).toEqual([0, 0]);
      expect(warned).toEqual([]);
    });
  }

  test('cut off in the middle, its headers stripped: asked about again, and one write', async () => {
    let cut = true;
    gateway = async (request, next) => {
      const response = await stripped(await next(request));
      if (!cut) return response;
      cut = false;
      const body = new ReadableStream({
        pull: (controller) => controller.error(new TypeError('network error')),
      });
      return new Response(body, { status: response.status });
    };
    const { outbox } = await queue(2);
    await outbox.replay();
    expect([outbox.size, outbox.refused().length]).toEqual([2, 0]);
    await outbox.replay();
    expect(saved).toEqual(['n1', 'n2']);
    expect([outbox.size, outbox.refused().length]).toEqual([0, 0]);
  });

  test('one that names the outcome of the key is asked nothing more', async () => {
    const { outbox } = await queue(3);
    await outbox.replay();
    expect(asked).toBe(3);
  });

  // What it has no key for the server runs again, so nothing may be asked twice that was answered once.
  test('of an action that takes no key, where a firewall stops a body that is not JSON: run once', async () => {
    output = () => Response.json({ ok: true }, { headers: { [BUILD]: 'b1' } });
    behindFirewall(() => new Response('<h1>blocked</h1>', { status: 403 }));
    const { outbox } = await queue(3);
    await outbox.replay();
    expect(saved).toEqual(['n1', 'n2', 'n3']);
    expect([outbox.size, asked]).toEqual([0, 3]);
  });

  test("an app's own transport is taken at its word", async () => {
    const { outbox } = await queue(2, async () => ({ anything: true }));
    await outbox.replay();
    expect([outbox.size, asked]).toEqual([0, 0]);
  });

  test('so is a `fetch` of its own making, as a test stands one in: no network answered it', async () => {
    globalThis.fetch = (async () => Response.json({ ok: true })) as unknown as typeof fetch;
    const { outbox } = await queue(2);
    await outbox.replay();
    expect(outbox.size).toBe(0);
  });
});

describe("a stranger's yes: nothing was saved, so nothing leaves the queue", () => {
  const STRANGERS: readonly (readonly [string, () => Response])[] = [
    ['a maintenance answer in JSON', () => Response.json({ status: 'maintenance' })],
    ['an empty 200', () => new Response('')],
    ['a 204', () => new Response(null, { status: 204 })],
    ['a maintenance page', () => page()],
    ['a sign-in page a redirect led to', () => to('/signin')],
    ['a sign-in answer in JSON a redirect led to', () => to('/signin.json')],
    ["an answer of the app's own a redirect led to", () => to('/signin-of-the-app.json')],
  ];
  for (const [what, answer] of STRANGERS) {
    test(`${what}: all wait, the page is told once, and all land when it is gone`, async () => {
      const open = gateway;
      gateway = async (request) => {
        const { pathname } = new URL(request.url);
        if (pathname === '/signin') return page();
        if (pathname === '/signin.json') return Response.json({ signin: true });
        if (pathname === '/signin-of-the-app.json') {
          return Response.json({ signin: true }, { headers: { [BUILD]: 'b1' } });
        }
        return answer();
      };
      const { outbox, warned } = await queue(3);
      for (let pass = 0; pass < 3; pass += 1) await outbox.replay();
      expect(saved).toEqual([]);
      expect([outbox.size, outbox.refused().length]).toEqual([3, 0]);
      expect(warned).toEqual(['X_CLIENT_TRANSPORT_FAILED body']);
      gateway = open;
      await outbox.replay();
      expect(saved).toEqual(['n1', 'n2', 'n3']);
      expect(outbox.size).toBe(0);
    });
  }

  test("a page of the app's own, build and all, is no answer to a write: it waits", async () => {
    gateway = async () =>
      new Response('<h1>shell</h1>', { headers: { [BUILD]: 'b1', 'content-type': 'text/html' } });
    const { outbox } = await queue(2);
    await outbox.replay();
    expect([outbox.size, saved]).toEqual([2, []]);
  });

  // A 4xx with no code of ours says that somebody read the body, not that it was the app.
  const FIREWALLS: readonly (readonly [string, () => Response])[] = [
    ['a page', () => new Response('<h1>blocked</h1>', { status: 403 })],
    ['a JSON', () => Response.json({ message: 'not json' }, { status: 400 })],
  ];
  for (const [what, blocks] of FIREWALLS) {
    test(`a firewall that answers the question with ${what}, and headers stripped: told, and nothing waits a day`, async () => {
      gateway = async (request, next) => stripped(await next(request));
      behindFirewall(blocks);
      const { outbox } = await queue(3);
      for (let pass = 0; pass < 4; pass += 1) await outbox.replay();
      expect(saved).toEqual(['n1', 'n2', 'n3']);
      expect(outbox.size).toBe(0);
      expect(outbox.refused().map((one) => one.mayHaveLanded)).toEqual([true, true, true]);
    });

    test(`the same firewall before a wall that says yes in JSON: no write is taken for saved`, async () => {
      gateway = async () => Response.json({ status: 'maintenance' });
      behindFirewall(blocks);
      const { outbox } = await queue(3);
      for (let pass = 0; pass < 4; pass += 1) await outbox.replay();
      expect(saved).toEqual([]);
      expect(outbox.refused().map((one) => one.mayHaveLanded)).toEqual([true, true, true]);
    });
  }

  test('the same firewall before a maintenance page: all wait, and land when it is gone', async () => {
    const open = gateway;
    gateway = async () => page();
    behindFirewall(() => new Response('<h1>blocked</h1>', { status: 403 }));
    const { outbox } = await queue(3);
    for (let pass = 0; pass < 4; pass += 1) await outbox.replay();
    expect([outbox.size, outbox.refused().length]).toEqual([3, 0]);
    gateway = open;
    await outbox.replay();
    expect(saved).toEqual(['n1', 'n2', 'n3']);
  });

  test('a proxy with too many requests for the question, and headers stripped: they wait, and all is saved', async () => {
    const open: typeof gateway = async (request, next) => stripped(await next(request));
    gateway = open;
    behindFirewall(() => new Response('slow down', { status: 429 }));
    const { outbox } = await queue(3);
    for (let pass = 0; pass < 4; pass += 1) await outbox.replay();
    expect([outbox.size, outbox.refused().length]).toEqual([3, 0]);
    gateway = open;
    await outbox.replay();
    expect(saved).toEqual(['n1', 'n2', 'n3']);
    expect([outbox.size, outbox.refused().length]).toEqual([0, 0]);
  });

  test('one that answers for one write only: the app is there, so the queue does not wait for it', async () => {
    // A CDN that answers the app's 404 with its index page and a 200, as for a single-page app.
    gateway = async (request, next) => {
      const text = await request.clone().text();
      return text.includes('n1') ? page() : next(request);
    };
    const { outbox, warned } = await queue(3);
    await outbox.replay();
    // The first time it may be one node of a deploy, so it is asked about once more.
    expect([saved.length, outbox.size]).toEqual([0, 3]);
    await outbox.replay();
    expect(saved).toEqual(['n2', 'n3']);
    expect(outbox.refused()).toMatchObject([{ key: 'k1', mayHaveLanded: true }]);
    expect(outbox.size).toBe(0);
    expect(warned).toEqual(['X_CLIENT_TRANSPORT_FAILED body', 'X_CLIENT_TRANSPORT_FAILED body']);
  });

  const NODES: readonly (readonly [string, () => Response])[] = [
    ['a JSON of its own', () => Response.json({ status: 'maintenance' })],
    ["a redirect to a JSON of the app's", () => to('/api/me')],
    ['an empty 200', () => new Response('')],
    ['a page', () => page()],
  ];
  for (const [what, answer] of NODES) {
    test(`one node of a deploy, answering ${what} while the next request reaches the app`, async () => {
      let sent = 0;
      gateway = async (request, next) => {
        if (new URL(request.url).pathname === '/api/me') {
          return Response.json({ id: 'u1' }, { headers: { [BUILD]: 'b1' } });
        }
        sent += 1;
        return sent === 1 ? answer() : next(request);
      };
      const { outbox } = await queue(2);
      await outbox.replay();
      expect([saved.length, outbox.size]).toEqual([0, 2]);
      await outbox.replay();
      expect(saved).toEqual(['n1', 'n2']);
      expect([outbox.size, outbox.refused().length]).toEqual([0, 0]);
    });
  }
});
