// The DOM conformance cases on REAL Chrome, through the shared CDP lease: the same list and the same
// expected values `island-dom-conformance.test.ts` holds the micro-DOM to. A case red here is a
// wrong expectation, never a browser bug — so a green pair is the micro-DOM agreeing with a browser.
//
//   bun test ./packages/testing/src/island-dom-conformance.e2e.test.ts
//
// Skips with no browser on the machine, and refuses to where `E2E_BROWSER_REQUIRED=1` promised one.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { findChrome } from '@ultimat3/scraping/cdp';
import type { E2eBrowser } from './cdp-browser';
import {
  E2E_BROWSER_OPEN_MS,
  E2E_TAB_OPEN_MS,
  openE2eBrowser,
  openE2eBrowserIfAvailable,
} from './cdp-browser';
import type { E2eBrowserLease } from './cdp-browser-lease';
import { leaseE2eBrowser } from './cdp-browser-lease';
import type { E2eTab } from './cdp-e2e-page';
import type { DomConformanceCase } from './island-dom-conformance-fixture';
import { DOM_CONFORMANCE_CASES } from './island-dom-conformance-fixture';

const required = process.env['E2E_BROWSER_REQUIRED'] === '1';
const noBrowser = (await findChrome(process.env)) === undefined && !required;

/**
 * One case as an expression: `html` through a `<template>` into a `<div>` — detached, or in the
 * page's `body` for a `connected` case and taken out again — then `run`.
 */
const expressionOf = (each: DomConformanceCase): string =>
  `(() => { const template = document.createElement('template'); template.innerHTML = ${JSON.stringify(each.html)};
const host = document.createElement('div'); host.appendChild(document.importNode(template.content, true));
${each.connected === true ? 'document.body.appendChild(host);' : ''}
try { return JSON.stringify((${each.run.toString()})(host)); } finally { host.remove(); } })()`;

describe.skipIf(noBrowser)('Chrome · DOM conformance', () => {
  let lease: E2eBrowserLease | undefined;
  let tab: E2eTab | undefined;

  beforeAll(async () => {
    lease = leaseE2eBrowser('testing:island-dom-conformance', () =>
      required ? openE2eBrowser() : openE2eBrowserIfAvailable(),
    );
    const browser: E2eBrowser | undefined = await lease.opened;
    if (browser === undefined) expect.unreachable('a browser was found and then would not open');
    tab = await browser.session.newTab();
    await tab.goto('about:blank');
  }, E2E_BROWSER_OPEN_MS + E2E_TAB_OPEN_MS);

  afterAll(async () => {
    await tab?.close();
    await lease?.release();
  }, E2E_BROWSER_OPEN_MS);

  for (const each of DOM_CONFORMANCE_CASES) {
    test(each.name, async () => {
      if (tab === undefined) expect.unreachable('no tab');
      const answer = await tab.evaluate(expressionOf(each));
      if (typeof answer !== 'string') expect.unreachable('the case answers JSON');
      expect(JSON.parse(answer) as unknown).toEqual(each.expected);
    });
  }
});
