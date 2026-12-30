// The refusals of the tab and dialog verbs. Apart from `error-throws.ts` at that file's ceiling.

import { ScrapeError } from './errors';

export const popupTimeout = (ms: number, url: string): ScrapeError =>
  new ScrapeError({
    code: 'X_SCRAPE_TIMEOUT',
    cause: `no tab opened within ${String(ms)}ms of the last click, key or navigation on ${url}`,
    fix: `await page.click('<what opens the tab>'); const tab = await page.popup({ timeout: ${String(ms * 2)} })   // nothing between the two that clicks, presses or navigates — a site that loads in the same tab opens none: read page itself`,
    meta: { what: 'page.popup()', ms, url },
  });

/** A driver from outside this package, written before the port had the member. */
export const targetIncomplete = (driver: string, member: 'popup' | 'answerDialogs'): ScrapeError =>
  new ScrapeError({
    code: 'X_SCRAPE_LAUNCHER_INCOMPLETE',
    cause: `the ${driver} driver's ScrapeTarget has no ${member}(), so this page cannot do what was asked`,
    fix: `grep -rn --include='*.ts' -e 'ScrapeTarget' .   # that driver's target: add ${member}(), whose own comment in @ultimat3/scraping says what it owes — or run the scrape on localBrowser() or remoteBrowser()`,
    meta: { driver, missing: member },
  });
