/**
 * e2e — an invite, the whole way a person goes: ada asks for lin on the roster, lin opens the link
 * the mail carries, signs in, is brought back to it, accepts with an impatient double click and
 * reads Acme's feed; then ada removes her, and the same link opens nothing. On a RUNNING app over a
 * seeded database, where nobody has an `x_users` row and lin has no seat anywhere.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { E2eApp, E2eTab } from '@ultimat3/testing';
import { E2E_GOTO_MS, E2E_TAB_OPEN_MS } from '@ultimat3/testing';
import { DEV_PERSONA_COOKIE } from '../app/auth/dev-sign-in';
import { INVITE_ACCEPT_PATH, INVITES_PATH } from '../app/orgs/invite-link';
import { readFlag, readText } from './fixtures/page-reads';
import type { AcceptanceBrowser } from './fixtures/postly';
import {
  ACCEPTANCE_CLOSE_MS,
  ACCEPTANCE_OPEN_MS,
  acceptanceBrowser,
  fail,
  noBrowser,
  POSTS,
  SIGN_IN_MS,
  signInAs,
  startPostly,
} from './fixtures/postly';

const LIN = 'lin@postly.example';
const SIGNED_IN_AS = `You are signed in as ${LIN}.`;
const SIGN_OUT = 'form[action="/api/sessions/end"] button';
const ACCEPT = 'form[action="/api/invites/accept"] button';
/** Two clicks 40 ms apart, in one call: a second call could find the page already gone. */
const DOUBLE_CLICK_ACCEPT = `(() => {
  const button = document.querySelector('${ACCEPT}');
  button.click();
  setTimeout(() => button.click(), 40);
})()`;
const TEXT = 'document.body.innerText';
const shows = (text: string): string => `${TEXT}.includes(${JSON.stringify(text)})`;
/** Lin's line of the roster, `''` when it has none. */
const LIN_ROW = `([...document.querySelectorAll('li')].map((row) => row.innerText).find((row) => row.includes('${LIN}')) ?? '')`;

/** The accept link in the newest mail to lin that `x dev`'s mailbox caught. */
async function mailedLink(app: E2eApp): Promise<string> {
  for (let waited = 0; waited < 15_000; waited += 200) {
    const mailbox = await fetch(`${app.base}/_x/mail?json=1`, {
      signal: AbortSignal.timeout(10_000),
    });
    const link = /http[^\s"\\]+\/orgs\/invites\/accept\?[^\s"\\]+/.exec(await mailbox.text())?.[0];
    if (link !== undefined) return link.replaceAll('&amp;', '&');
    await Bun.sleep(200);
  }
  return fail('no invite reached the mailbox in 15 s');
}

describe.skipIf(noBrowser)('an invite', () => {
  let app: E2eApp;
  let browser: AcceptanceBrowser;
  let tab: E2eTab;

  beforeAll(
    async () => {
      app = await startPostly();
      browser = await acceptanceBrowser();
      await signInAs(browser.session, app, 'ada');
      // The development issuer's answer to who is at the keyboard, once somebody signs in.
      await browser.session.setCookie(app.base, DEV_PERSONA_COOKIE, 'lin');
      tab = await browser.session.newTab();
      await tab.goto(`${app.base}${INVITES_PATH}`);
    },
    ACCEPTANCE_OPEN_MS + 2 * SIGN_IN_MS + E2E_TAB_OPEN_MS + E2E_GOTO_MS,
  );

  afterAll(async () => {
    await tab?.close();
    await browser?.close();
    await app?.stop();
  }, ACCEPTANCE_CLOSE_MS);

  test('is asked for, mailed, accepted by the person it names, and over once they are removed', async () => {
    await tab.evaluate(`document.querySelector('input[type="email"]').value = '${LIN}'`);
    await tab.pointerClick('form[action="/api/members/invite"] button');
    await tab.waitFor(
      `${LIN_ROW}.includes('Invited as Author')`,
      "lin's open invite on the roster",
    );
    const link = await mailedLink(app);
    expect(link).toStartWith(`${app.base}${INVITE_ACCEPT_PATH}?`);

    // Nobody is signed in: the page asks for that first, and the sign-in comes back to it.
    await tab.pointerClick(SIGN_OUT);
    await tab.waitFor("location.pathname === '/'", 'ada to be signed out');
    await tab.goto(link);
    expect(await readFlag(tab, `document.querySelector('${ACCEPT}')`)).toBe(false);
    await tab.pointerClick('a[href="/auth/sso/dev"]');
    await tab.waitFor(shows(SIGNED_IN_AS), 'the sign-in to come back to the invite');
    expect(await readText(tab, 'location.href')).toBe(link);

    // The text is on screen before the router runs, and it is the router that ignores a second submit.
    await tab.waitFor('window.__xNavigation !== undefined', 'the router to start');
    await tab.evaluate(DOUBLE_CLICK_ACCEPT);
    await tab.waitFor("location.pathname === '/feed'", 'lin to land on the feed');
    await tab.waitFor(shows(POSTS.tenancy.title), "Acme's posts on lin's feed");
    expect(await readFlag(tab, shows(POSTS.offline.title))).toBe(false);
    // Hers, by a session of her own: the roster is an admin's page and she is an author.
    await tab.goto(link);
    expect(await readText(tab, TEXT)).toContain('You are already a member of Acme Editorial.');

    await tab.goto(`${app.base}/feed`);
    await tab.pointerClick(SIGN_OUT);
    await tab.waitFor("location.pathname === '/'", 'lin to be signed out');
    await signInAs(browser.session, app, 'ada');
    await tab.goto(`${app.base}${INVITES_PATH}`);
    expect(await readText(tab, LIN_ROW)).toContain('Author');
    await tab.pointerClick('button[aria-label="Remove lin"]');
    await tab.waitFor(`${LIN_ROW} === ''`, 'lin to leave the roster');

    // The old link, opened by the account it seated: signed in, and refused.
    await tab.pointerClick(SIGN_OUT);
    await tab.waitFor("location.pathname === '/'", 'ada to be signed out again');
    await tab.goto(link);
    await tab.pointerClick('a[href="/auth/sso/dev"]');
    await tab.waitFor(shows(SIGNED_IN_AS), 'the second sign-in to come back');
    await tab.pointerClick(ACCEPT);
    await tab.waitFor(shows(`This link does not work for ${LIN}.`), 'the old link to be refused');
    await tab.goto(`${app.base}/feed`);
    expect(await readFlag(tab, shows(POSTS.tenancy.title))).toBe(false);
  }, 120_000);
});
