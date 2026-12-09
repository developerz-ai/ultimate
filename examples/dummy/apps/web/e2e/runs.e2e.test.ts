/**
 * e2e — the run console, in a real browser against `x dev`: a member connects a site, starts a
 * run, WATCHES its events arrive over the page's one socket with no reload, answers the code the
 * site asks for, and sees the run resume and finish.
 *
 * Everything between the click and the last row is another process's work: the worker claims the
 * job, the scrape waits on the stored event bus with its (recorded) browser open, and each
 * `run_events` row reaches this tab as a live-query patch. The verdict is the RENDERED page,
 * read by `data-*` — never a store, and never words a locale would change.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { ISLAND_FAILED_ATTRIBUTE, ISLAND_MOUNTED_ATTRIBUTE } from '@ultimat3/render';
import type { E2eApp, E2eTab } from '@ultimat3/testing';
import { DEFAULT_CDP_TIMEOUT_MS, E2E_GOTO_MS, E2E_TAB_OPEN_MS } from '@ultimat3/testing';
import { readFlag, readText } from './fixtures/page-reads';
import type { AcceptanceBrowser } from './fixtures/postly';
import {
  ACCEPTANCE_CLOSE_MS,
  ACCEPTANCE_OPEN_MS,
  acceptanceBrowser,
  fail,
  noBrowser,
  SIGN_IN_MS,
  signInAs,
  startPostly,
} from './fixtures/postly';

/** A marker a full page load would lose: the proof that what follows happened without a reload. */
const MARK = 'window.__runConsoleTab = "kept"';
const MARKED = 'window.__runConsoleTab === "kept"';

const consoleMounted = `(() => {
  const island = document.querySelector('[data-x-island*="run-console"]');
  if (!island) return false;
  const failed = island.getAttribute('${ISLAND_FAILED_ATTRIBUTE}');
  return failed ? 'the run console failed to mount: ' + failed : island.hasAttribute('${ISLAND_MOUNTED_ATTRIBUTE}');
})()`;

/** Type into a field the way a person does: the value, then the event Solid listens for. */
const type = (selector: string, value: string): string => `(() => {
  const field = document.querySelector(${JSON.stringify(selector)});
  if (!field) return false;
  field.value = ${JSON.stringify(value)};
  field.dispatchEvent(new Event('input', { bubbles: true }));
  return true;
})()`;

const submit = (selector: string): string => `(() => {
  const form = document.querySelector(${JSON.stringify(selector)});
  if (!form) return false;
  form.requestSubmit();
  return true;
})()`;

const click = (selector: string): string => `(() => {
  const control = document.querySelector(${JSON.stringify(selector)});
  if (!control) return false;
  control.click();
  return true;
})()`;

// Parenthesised: `a ?? null === 'done'` is `a ?? (null === 'done')`, which any state satisfies.
const runState = `(document.querySelector('[data-role="run"]')?.dataset.state ?? null)`;
// A `Timeline` row: keyed by `seq` (`data-key`), its step's kind on the title (`data-kind`).
const eventKinds = `[...document.querySelectorAll('[data-role="run-events"] li')].map((row) => row.querySelector('[data-kind]').dataset.kind).join(',')`;
const eventSeqs = `[...document.querySelectorAll('[data-role="run-events"] li')].map((row) => row.dataset.key).join(',')`;

/** The created-range calendar's control, inside the run console island. */
const CALENDAR = '[data-x-island*="run-console"] button[aria-haspopup="dialog"]';
const calendarExpanded = `(document.querySelector('${CALENDAR}')?.getAttribute('aria-expanded') ?? '')`;
/** `(pointer: fine)` answered as a desktop with a mouse answers it; every other query as before. */
const FINE_POINTER = `(() => {
  const real = window.matchMedia.bind(window);
  window.matchMedia = (query) => query.includes('pointer: fine')
    ? { matches: true, media: query, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false }
    : real(query);
  return true;
})()`;

const act = async (tab: E2eTab, expression: string, what: string): Promise<void> => {
  if (!(await readFlag(tab, expression))) fail(`could not ${what}`);
};

describe.skipIf(noBrowser)('the run console', () => {
  let app: E2eApp;
  let browser: AcceptanceBrowser;
  let tab: E2eTab;

  beforeAll(
    async () => {
      app = await startPostly('dev');
      browser = await acceptanceBrowser();
      await signInAs(browser.session, app, 'ada');
      tab = await browser.session.newTab();
      await tab.goto(`${app.base}/runs`);
      await tab.waitFor(consoleMounted, 'the run console to mount');
      const mounted = await tab.evaluate(consoleMounted);
      if (typeof mounted === 'string') fail(mounted);
      await tab.evaluate(MARK);
    },
    // The mount's `waitFor` at its default deadline, then the two reads after it.
    ACCEPTANCE_OPEN_MS + SIGN_IN_MS + E2E_TAB_OPEN_MS + E2E_GOTO_MS + 3 * DEFAULT_CDP_TIMEOUT_MS,
  );

  afterAll(async () => {
    await tab?.close();
    await browser?.close();
    await app?.stop();
  }, ACCEPTANCE_CLOSE_MS + DEFAULT_CDP_TIMEOUT_MS);

  test('a member with no connection connects a site, and the picker takes its place', async () => {
    await tab.waitFor(
      `document.querySelector('[data-role="connect"]') !== null`,
      'the connect form',
    );
    await act(tab, type('[data-role="connect"] input:not([type="password"])', 'Ledger'), 'name it');
    const secret = 'correct horse battery staple';
    await act(tab, type('[data-role="connect"] input[type="password"]', secret), 'type the secret');
    await act(tab, submit('[data-role="connect"]'), 'submit the connect form');

    await tab.waitFor(`document.querySelector('#run-start') !== null`, 'the start control');
    // The credential went to the server and nowhere on the page.
    expect(await readText(tab, 'document.body.innerHTML')).not.toContain(secret);
  }, 60_000);

  test('a started run shows its first event arriving, with no reload', async () => {
    await act(tab, click('#run-start'), 'click start');

    await tab.waitFor(`${runState} === 'awaiting'`, 'the run to reach its prompt');
    // The first event is seq 1 — the one a reader asking for `seq > 0` over a 0-based run lost.
    expect(await readText(tab, eventSeqs)).toBe('1');
    expect(await readText(tab, eventKinds)).toBe('prompt');
    expect(await readFlag(tab, MARKED)).toBe(true);
  }, 60_000);

  test('answering the prompt resumes the run, and its remaining events arrive in order', async () => {
    await act(tab, type('[data-role="prompt"] input', '482913'), 'type the code');
    await act(tab, submit('[data-role="prompt"]'), 'send the code');

    await tab.waitFor(`${runState} === 'done'`, 'the run to finish');
    expect(await readText(tab, eventSeqs)).toBe('1,2,3,4,5');
    expect(await readText(tab, eventKinds)).toBe('prompt,answered,navigated,extracted,done');
    // The same document throughout: every row above arrived over the socket.
    expect(await readFlag(tab, MARKED)).toBe(true);
    // A finished run has nothing to answer and nothing to cancel.
    expect(await readFlag(tab, `document.querySelector('[data-role="prompt"]')`)).toBe(false);
    // What it used arrives once the queue settled it — one more row over the same socket, drawn
    // as its own block and never as a step of the run.
    await tab.waitFor(
      `document.querySelector('[data-role="run-usage"]') !== null`,
      'what the run used',
    );
    expect(await readText(tab, eventSeqs)).toBe('1,2,3,4,5');
  }, 60_000);
  // A REAL press, never `el.click()`: Solid 2 runs the opening effect between the click's own
  // listeners, so a layer that listens for an outside press on open can see the press that opened
  // it and close at once — green under every script-dispatched click, broken under a person's.
  test('a real click opens the created-range calendar, and it stays open', async () => {
    // Headless Chrome has no fine pointer, so the picker would stay two native date fields: the
    // page answers as a desktop's does, then soft-navigates so the island mounts again under it.
    await tab.evaluate(FINE_POINTER);
    await tab.evaluate(
      `(() => { window.__landed = undefined; document.addEventListener('ultimate:navigated', () => { window.__landed = location.pathname; }, { once: true }); const a = document.createElement('a'); a.id = 'to-runs'; a.href = '/runs?calendar=1'; a.textContent = 'x'; document.querySelector('main').append(a); return true; })()`,
    );
    await tab.click('#to-runs');
    await tab.waitFor(`window.__landed === '/runs'`, 'the soft navigation back to /runs');
    await tab.waitFor(`document.querySelector('${CALENDAR}') !== null`, 'the calendar control');

    await tab.pointerClick(CALENDAR);
    await tab.waitFor(`${calendarExpanded} === 'true'`, 'the calendar to open');
    // Two frames on: every listener of that click, and every effect it scheduled, has run.
    await tab.evaluate(
      'new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))',
    );
    expect(await readText(tab, calendarExpanded)).toBe('true');
    expect(await readFlag(tab, `document.querySelector('[role="dialog"][id]') !== null`)).toBe(
      true,
    );
    await tab.press('Escape');
    await tab.waitFor(`${calendarExpanded} === 'false'`, 'Escape to close it');
  }, 60_000);
});
