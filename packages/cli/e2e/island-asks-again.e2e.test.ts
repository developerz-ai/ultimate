// An island whose script did not arrive, in a real Chrome, under the runtime a page ships: it is
// asked for once more by itself, also when the one that failed is a chunk it imports, and only a
// press asks for one that is gone. Whether a browser asks again for a module that failed is the
// browser's own rule, so no stand-in can show it. Skips with no Chrome, unless
// E2E_BROWSER_REQUIRED=1.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { hydrateRuntime } from '@ultimat3/render';
import { findChrome } from '@ultimat3/scraping/cdp';
import type { E2eBrowser } from '@ultimat3/testing';
import {
  DEFAULT_CDP_TIMEOUT_MS,
  E2E_BROWSER_OPEN_MS,
  openE2eBrowser,
  openE2eBrowserIfAvailable,
} from '@ultimat3/testing';

const FILES: Readonly<Record<string, string>> = {
  'entry.js': `import { word } from './shared.js';
export function mount(el) { el.textContent = word; }`,
  'shared.js': "export const word = 'live';",
};

/** Which file each page is refused, how often, and with what; every later request gets the file. */
interface Refusal {
  readonly file: string;
  readonly times: number;
  readonly answer: ResponseInit;
}
const REFUSALS: Readonly<Record<string, Refusal>> = {
  // Twice: the import, and the look at its address that reads `retry-after`.
  limited: { file: 'entry.js', times: 2, answer: { status: 429, headers: { 'retry-after': '1' } } },
  'shared-lost': { file: 'shared.js', times: 1, answer: { status: 503 } },
  gone: { file: 'entry.js', times: Number.POSITIVE_INFINITY, answer: { status: 404 } },
};

/** Each page has files of its own: the browser keeps what it was given. */
const page = (name: string): string => {
  const entry = `/${name}/entry.js`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${name}</title></head>
<body><main><div data-x-island="one-1" data-x-hydrate="idle" data-x-entry="${entry}">
<button>server</button></div></main>
${hydrateRuntime([{ islandId: 'one-1', strategy: 'idle', entry }])}</body></html>`;
};

const chrome = await findChrome(process.env);
const required = process.env['E2E_BROWSER_REQUIRED'] === '1';
/** The runtime looks 1 to 3 s after the failure, and imports as long after that as the answer says. */
const WAIT_MS = 15_000;
const TIMEOUT_MS = 2 * WAIT_MS + 4 * DEFAULT_CDP_TIMEOUT_MS;

describe.skipIf(chrome === undefined && !required)('an island whose script did not arrive', () => {
  let server: ReturnType<typeof Bun.serve> | undefined;
  let browser: E2eBrowser | undefined;
  let asked: string[] = [];

  const tab = () => browser?.page ?? expect.unreachable('no browser was opened');
  const open = async (name: string): Promise<void> => {
    asked = [];
    await tab().goto(`http://localhost:${String(server?.port)}/${name}`);
    await tab().waitFor("document.querySelector('[data-x-failed]') !== null", 'a failure', WAIT_MS);
  };
  const mounted = (): Promise<void> =>
    tab().waitFor(
      "document.querySelector('[data-x-mounted]')?.textContent === 'live'",
      'the island to mount by itself',
      WAIT_MS,
    );
  const times = (file: string): number => asked.filter((one) => one === file).length;
  /** The entry was asked for `count` times, or the wait is over. */
  const seen = async (count: number): Promise<void> => {
    const until = performance.now() + WAIT_MS;
    // real-clock: Chrome is another process, which no fake timer moves.
    while (times('entry.js') < count && performance.now() < until) await Bun.sleep(50);
  };

  beforeAll(async () => {
    server = Bun.serve({
      port: 0,
      fetch: (request) => {
        const [, name = '', file = ''] = new URL(request.url).pathname.split('/');
        const code = FILES[file];
        if (code === undefined)
          return new Response(page(name), { headers: { 'content-type': 'text/html' } });
        asked.push(file);
        const refusal = REFUSALS[name];
        if (refusal?.file === file && times(file) <= refusal.times)
          return new Response('', refusal.answer);
        return new Response(code, {
          headers: {
            'content-type': 'text/javascript',
            'cache-control': 'public, max-age=31536000, immutable',
          },
        });
      },
    });
    browser = await (required ? openE2eBrowser() : openE2eBrowserIfAvailable());
    if (browser === undefined) expect.unreachable('E2E_BROWSER_REQUIRED=1 and no Chrome was found');
  }, E2E_BROWSER_OPEN_MS);

  afterAll(async () => {
    await browser?.close();
    server?.stop(true);
  }, E2E_BROWSER_OPEN_MS);

  test(
    'refused by a limit: it mounts by itself once the limit lets go',
    async () => {
      await open('limited');
      await mounted();
      expect(await tab().evaluate("document.querySelector('[data-x-failed]')")).toBeNull();
      expect(times('entry.js')).toBe(3);
    },
    TIMEOUT_MS,
  );

  test(
    'a chunk it imports was lost: the same address is asked for again, and it mounts',
    async () => {
      await open('shared-lost');
      await mounted();
      expect(times('shared.js')).toBe(2);
    },
    TIMEOUT_MS,
  );

  test(
    'gone for good: one look and one import by itself, then only a press asks',
    async () => {
      await open('gone');
      await seen(3);
      // real-clock: "and no more" has no event; the runtime would have asked within 3 s.
      await Bun.sleep(3_500);
      expect(times('entry.js')).toBe(3);
      await tab().evaluate("void document.querySelector('button').click()");
      await seen(4);
      expect(times('entry.js')).toBe(4);
    },
    TIMEOUT_MS + 5_000,
  );
});
