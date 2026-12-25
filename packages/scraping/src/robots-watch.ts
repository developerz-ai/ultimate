// robots.txt, asked of the pages a run reaches WITHOUT `page.goto()`: a click, a form, a script, a
// redirect. `goto()` refuses a disallowed path; these were opened with nothing said. On this major
// they still open, so a scraper in production does not stop between two minors, and the run's log
// says once per rule what the next major refuses.

import type { SessionInit } from './driver';
import { errorCode } from './failures';
import { clamped } from './rings';

/** Called with the address of every top-level document a driver is about to load. */
export type DocumentWatch = (url: string) => void;

/** The line the warning writes. Stable: an alert is keyed on it. */
const DISALLOWED_EVENT = 'scrape.robots.disallowed';

/** Once per scraper, origin and rule per process: a scrape on a schedule must not log per run. */
const warned = new Set<string>();
/** The rules are the scraped sites' own text, so the memory of them has a limit. */
const MAX_WARNED = 1_024;

/** Test seam: the next disallowed page of every rule warns again. */
export const resetRobotsWarnings = (): void => warned.clear();

const ruleOf = (thrown: unknown): string | undefined => {
  const rule = (thrown as { meta?: { rule?: unknown } } | undefined)?.meta?.rule;
  return typeof rule === 'string' ? `Disallow: ${clamped(rule)}` : undefined;
};

/**
 * Never awaited by the driver: a slow or hung robots.txt delays the line, not the page. `goto()`'s
 * own address passes through here too and costs nothing — the gate just allowed it, from its cache.
 */
export function robotsWatch(
  session: Pick<SessionInit, 'name' | 'logger' | 'robots' | 'signal'>,
): DocumentWatch | undefined {
  const { name, logger, robots, signal } = session;
  if (robots === undefined || robots.ignoredBecause !== undefined) return undefined;
  /**
   * Origins whose file could not be read in this run. The gate keeps no failure, so that `goto()`
   * recovers with the site; here the one warning is said, and asking again for every page a scraper
   * clicks only adds load to a server that is already down.
   */
  const unreadable = new Set<string>();
  const refused = (origin: string, thrown: unknown): void => {
    // A cancelled run cancels its own robots read, and that says nothing about the site.
    if (signal?.aborted === true || errorCode(thrown) !== 'X_SCRAPE_ROBOTS_DISALLOWED') return;
    const rule = ruleOf(thrown);
    if (rule === undefined) unreadable.add(origin);
    const key = JSON.stringify([name, origin, rule]);
    if (warned.has(key)) return;
    if (warned.size >= MAX_WARNED) warned.clear();
    warned.add(key);
    const why =
      rule === undefined
        ? `the robots.txt of ${origin} could not be read, which counts as a disallow`
        : `the robots.txt of ${origin} disallows it (${rule})`;
    // The origin and the rule, never the address: a URL a site hands out may hold a token.
    logger.warn(DISALLOWED_EVENT, {
      code: 'X_SCRAPE_ROBOTS_DISALLOWED',
      origin,
      rule,
      cause: `scrape "${name}" opened a page through a click, a form, a script or a redirect, and ${why}. It was opened; the next major refuses it, as page.goto() does today`,
      fix: `robots: { ignore: '<the written reason this run is permitted>' }   // on scrape("${name}") — or do not open that page`,
    });
  };
  // `async`, so a hand-written gate that throws straight away is caught like one that rejects.
  const ask = async (url: string): Promise<void> => robots.assertAllowed(url);
  return (url) => {
    const origin = URL.parse(url)?.origin;
    // What is no address has no site, and so no robots.txt to ask.
    if (origin === undefined || unreadable.has(origin)) return;
    ask(url).catch((thrown: unknown) => refused(origin, thrown));
  };
}
