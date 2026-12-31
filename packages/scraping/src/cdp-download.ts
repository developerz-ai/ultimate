// The browser driver's `download()`: the file's bytes taken off the WIRE — the browser-level
// `Fetch` pause at the Response stage — never out of a download directory, which on
// `remoteBrowser()` is somebody else's disk. `Browser.downloadWillBegin` names the file.
//
// Measured on Chrome 157 (2026-11-15): the pause hands over the body before Chrome decides to
// download, and the event follows with the URL and the suggested name. Every read is byte-capped
// (`cdp-download-read.ts`): a scraped page chooses what it serves.

import type { SleepClock } from '@ultimat3/core';
import { finiteCount } from '@ultimat3/core';
import { DEFAULT_MAX_DOWNLOAD_BYTES, readCapped } from './cdp-download-read';
import type { CdpBrowserSessionLike, CdpPageLike, CdpSessionLike } from './cdp-port';
import type { SiteTab, TabBook } from './cdp-tab-book';
import { deadline } from './clock';
import { downloadTimeout } from './error-throws';
import type { ScrapeDownloadFile } from './target';

/**
 * How many captured bodies, and how many finished files, are held at once. Bounded because a body
 * is captured BEFORE Chrome says whether it is a download — a run that navigates to a thousand
 * JSON documents must not hold all of them waiting for a `download()` nobody calls.
 */
export const MAX_HELD_DOWNLOADS = 8;

/** How often `next()` looks again, at most, while a download is still on the wire. */
const POLL_MS = 50;

export interface DownloadCatcher {
  /**
   * Asked by `armBrowser` for every RESPONSE-stage pause, before the response is released: once
   * released, the body belongs to the download manager and the protocol has no read for it.
   * `true` when it released the response itself (`cdp-download-read.ts`).
   */
  capture(paused: unknown, session: CdpSessionLike): Promise<boolean>;
  /** Subscribes to the browser's download events, and turns Chrome's own write to disk off. */
  arm(session: CdpBrowserSessionLike): Promise<void>;
  /** A trigger happened on `page`, already in the tab book: what it had so far is let go. */
  mark(page: CdpPageLike): void;
  /** The file `page` is answered, by the one rule in `downloadCatcher`, or `X_SCRAPE_DOWNLOAD_TIMEOUT`. */
  next(
    page: CdpPageLike,
    timeoutMs: number,
    url: string,
    signal?: AbortSignal,
  ): Promise<ScrapeDownloadFile>;
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : undefined;

const headerOf = (headers: unknown, name: string): string => {
  if (!Array.isArray(headers)) return '';
  for (const entry of headers) {
    const header = record(entry);
    if (typeof header?.['name'] === 'string' && header['name'].toLowerCase() === name) {
      return typeof header['value'] === 'string' ? header['value'] : '';
    }
  }
  return '';
};

/**
 * Whether a document response could become a download. An attachment always can; so can anything
 * that is not a page — `<a download href="/x.csv">` sends no `Content-Disposition` at all. An HTML
 * page is the one shape skipped, because it is every ordinary navigation of the run and reading
 * its body would cost each one a second copy. A redirect has no body to read.
 */
export function downloadCandidate(status: number, headers: unknown): boolean {
  if (status >= 300 && status < 400) return false;
  if (headerOf(headers, 'content-disposition').toLowerCase().startsWith('attachment')) return true;
  const type = headerOf(headers, 'content-type').toLowerCase();
  return !(type.startsWith('text/html') || type.startsWith('application/xhtml+xml'));
}

const bytesOf = (body: string, base64: boolean): Uint8Array =>
  base64
    ? Uint8Array.from(atob(body), (character) => character.charCodeAt(0))
    : new TextEncoder().encode(body);

/**
 * `url` as a JavaScript string literal. The page minted it, so it is the page's text: JSON's
 * escaping plus `<` and the two line separators, which are the characters a literal pasted into
 * code may not carry raw — each can only sit inside the string, so `\u` always means an escape.
 */
const literalOf = (text: string): string =>
  JSON.stringify(text)
    .replaceAll('<', '\\u003c')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029');

/**
 * A `blob:` or `data:` download never touches the network, so no pause carried it. The page that
 * minted the URL can still read it: `fetch` in the page, base64 out, chunked so a large file does
 * not overflow `String.fromCharCode`'s argument list. Its size is read BEFORE its bytes, and one
 * over the cap answers `null` — the page's own memory, never the worker's, holds it.
 */
export const blobReadExpression = (url: string, maxBytes: number): string =>
  `(async () => { const r = await fetch(${literalOf(url)}); const blob = await r.blob(); if (blob.size > ${String(maxBytes)}) return null; const b = new Uint8Array(await blob.arrayBuffer()); let s = ''; for (let i = 0; i < b.length; i += 32768) s += String.fromCharCode.apply(null, b.subarray(i, i + 32768)); return btoa(s); })()`;

/** The origin that minted a `blob:`, or a document's own; nothing for an opaque one. */
const originOf = (url: string): string | undefined => {
  const origin = URL.canParse(url) ? new URL(url).origin : 'null';
  return origin === 'null' ? undefined : origin;
};

/**
 * Insertion order is age, so the first key is the one to drop: at most `MAX_HELD_DOWNLOADS`
 * bodies, and at most `maxBytes` of them together — so the worst a page can make this hold is
 * one cap's worth, however many non-page documents it loads.
 */
const held = (map: Map<string, Uint8Array>, key: string, value: Uint8Array, maxBytes: number) => {
  map.delete(key);
  map.set(key, value);
  let total = 0;
  for (const bytes of map.values()) total += bytes.length;
  for (const [oldest, bytes] of map) {
    if (map.size <= MAX_HELD_DOWNLOADS && total <= maxBytes) break;
    map.delete(oldest);
    total -= bytes.length;
  }
};

export function downloadCatcher(init: {
  readonly page: CdpPageLike;
  readonly clock: SleepClock;
  readonly tabs: TabBook;
  /** `BrowserOptions.maxDownloadBytes`; `DEFAULT_MAX_DOWNLOAD_BYTES` when absent. */
  readonly maxBytes?: number | undefined;
}): DownloadCatcher {
  // Screened: `NaN` is not nullish, and a `NaN` cap compares false both ways — every body read.
  const maxBytes = finiteCount(
    'localBrowser()',
    'maxDownloadBytes',
    init.maxBytes ?? DEFAULT_MAX_DOWNLOAD_BYTES,
    1,
  );
  const bodies = new Map<string, Uint8Array>();
  const { tabs } = init;
  /**
   * One rule. A file is the tab's whose frame it BEGAN in, or its opener's while the run has not
   * taken that tab: Chrome opens one for a `target="_blank"` file and closes it at once. Of the files
   * begun since its last trigger and READ by now, a page is answered the one that began last, and
   * from then on none that began before it. A newer one still being read is not waited for: it may be
   * long, or never end. So of two files of one click the reading decides: the older first, both are
   * answered, one a call; the newer first, the older is dropped, and nothing says so.
   */
  interface HeldFile {
    readonly began: number;
    readonly tab: SiteTab;
    readonly file: ScrapeDownloadFile;
  }
  /** In the order they began, whichever was read first. */
  const files: HeldFile[] = [];
  /** When the file a page was last answered began. */
  const answered = new WeakMap<CdpPageLike, number>();
  /** The page a tab's files are asked of. `popup()` may take the tab later: asked again each time. */
  const pageOf = (tab: SiteTab): CdpPageLike => {
    let holder = tab;
    while (!holder.taken && holder.opener !== undefined) holder = holder.opener;
    return holder.page ?? init.page;
  };
  const hold = (held: HeldFile): void => {
    files.push(held);
    files.sort((a, b) => a.began - b.began);
    if (files.length > MAX_HELD_DOWNLOADS) files.shift();
  };

  /**
   * Who can read a `blob:`: a document of the origin that minted it, in the tab the file began in or
   * the one the run has. The library may still be slow to tell of that tab. A `data:` address has no
   * origin, and any page reads it.
   */
  const readerOf = async (tab: SiteTab, url: string): Promise<Pick<CdpPageLike, 'evaluate'>> => {
    const origin = originOf(url);
    const among = (page: CdpPageLike | undefined): Pick<CdpPageLike, 'evaluate'> | undefined =>
      page && [page, ...page.frames()].find((each) => originOf(each.url()) === origin);
    const holder = pageOf(tab);
    if (origin === undefined) return holder;
    return among(holder) ?? among(await tab.loaded) ?? holder;
  };

  // Every failure below becomes NO file, and so `X_SCRAPE_DOWNLOAD_TIMEOUT` at the caller: these
  // run inside protocol event handlers, where a throw has no caller to reach and a floated
  // rejection is one Bun ends the process on.
  const begin = async (payload: unknown): Promise<void> => {
    const event = record(payload);
    const began = tabs.tick();
    const tab = tabs.tabOf(event?.['frameId']);
    const url = typeof event?.['url'] === 'string' ? event['url'] : '';
    const suggested = event?.['suggestedFilename'];
    const filename = typeof suggested === 'string' && suggested !== '' ? suggested : 'download';
    const captured = bodies.get(url);
    if (captured !== undefined) {
      bodies.delete(url);
      hold({ began, tab, file: { filename, bytes: captured } });
      return;
    }
    if (!url.startsWith('blob:') && !url.startsWith('data:')) return;
    const reader = await readerOf(tab, url);
    const encoded = await reader.evaluate(blobReadExpression(url, maxBytes));
    if (typeof encoded === 'string') {
      hold({ began, tab, file: { filename, bytes: bytesOf(encoded, true) } });
    }
  };

  return {
    async capture(paused, session): Promise<boolean> {
      const event = record(paused);
      const request = record(event?.['request']);
      const status = event?.['responseStatusCode'];
      const requestId = event?.['requestId'];
      const headers = event?.['responseHeaders'];
      if (typeof status !== 'number' || typeof request?.['url'] !== 'string') return false;
      if (typeof requestId !== 'string' || !downloadCandidate(status, headers)) return false;
      const url = request['url'];
      const length = Number(headerOf(headers, 'content-length') || Number.NaN);
      const read = await readCapped(
        session,
        {
          requestId,
          status,
          headers: Array.isArray(headers) ? headers : [],
          declaredLength: Number.isFinite(length) && length >= 0 ? length : undefined,
          attachment: headerOf(headers, 'content-disposition')
            .toLowerCase()
            .startsWith('attachment'),
        },
        maxBytes,
        (body) => held(bodies, url, body, maxBytes),
      );
      return read.released;
    },
    async arm(session): Promise<void> {
      session.on('Browser.downloadWillBegin', (payload) => {
        begin(payload).catch(() => undefined);
      });
      // `deny`: the bytes are already ours from the pause, so Chrome writing a second copy to a
      // directory on the browser's machine buys nothing — and on a launched worker it is a file
      // per download nobody deletes. `eventsEnabled` is what makes `downloadWillBegin` fire.
      await session.send('Browser.setDownloadBehavior', { behavior: 'deny', eventsEnabled: true });
    },
    mark(page): void {
      files.splice(0, files.length, ...files.filter(({ tab }) => pageOf(tab) !== page));
    },
    async next(page, timeoutMs, url, signal): Promise<ScrapeDownloadFile> {
      const budget = deadline(init.clock, timeoutMs, 'page.download()');
      for (;;) {
        const since = Math.max(tabs.markOf(page), answered.get(page) ?? 0);
        const newest = files.findLast(({ began, tab }) => began > since && pageOf(tab) === page);
        if (newest !== undefined) {
          files.splice(files.indexOf(newest), 1);
          answered.set(page, newest.began);
          return newest.file;
        }
        if (budget.expired()) throw downloadTimeout(timeoutMs, url);
        await init.clock.sleep(Math.min(POLL_MS, budget.remainingMs()), signal);
      }
    },
  };
}
