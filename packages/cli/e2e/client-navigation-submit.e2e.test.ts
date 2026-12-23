// One intent, one write, in a real Chrome: the double click and the repeated Enter a person makes
// while the first answer is on its way, the second button of the same form, a form the browser
// submits itself, what releases it — and the typed text that has to survive every ending but success.
//
//   bun test ./packages/cli/e2e/client-navigation-submit.e2e.test.ts
import { beforeEach, describe, expect, test } from 'bun:test';
import { tabPortOf } from '../../testing/src/cdp-ports';
import {
  currentTab,
  noBrowser,
  read,
  session,
  TIMEOUT_MS,
  useBrowser,
} from './client-navigation-fixture';
import {
  base,
  holdAnswers,
  reset,
  state,
  stored,
  writes,
} from './client-navigation-submit-fixture';

const open = async (): Promise<void> => {
  await currentTab().goto(`${base}/compose`);
  await currentTab().waitFor('window.__xNavigation !== undefined', 'the router to start');
  await read('sessionStorage.clear()');
  reset();
};

const FORM = (id: string): string => `document.getElementById('${id}')`;
const ELEMENTS = (id: string): string => `${FORM(id)}.elements`;

/** What a person fills in, and what the page shows of it now. */
const type = (form: string): Promise<unknown> =>
  read(`(() => {
    const f = document.getElementById('${form}').elements;
    f.title.value = 'mine'; f.body.value = 'two\\nlines'; f.secret.value = 'hunter2';
    f.urgent.checked = true; f.to.value = 'some';
  })()`);
const typed = (form: string): Promise<unknown> =>
  read(`(() => {
    const f = document.getElementById('${form}').elements;
    return [f.title.value, f.body.value, f.secret.value, f.urgent.checked, f.to.value];
  })()`);
const MINE = ['mine', 'two\nlines', '', true, 'some'];
const EMPTY = ['from the server', '', '', false, 'all'];

/** A real press at a point read beforehand: no question to the page between two of them. */
const pointOf = (form: string, intent: string): Promise<{ x: number; y: number }> =>
  read(`(() => {
    const button = document.querySelector('#${form} button[value="${intent}"]');
    button.scrollIntoView({ block: 'center', behavior: 'instant' });
    const box = button.getBoundingClientRect();
    return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
  })()`) as Promise<{ x: number; y: number }>;
const hit = async (at: { x: number; y: number }): Promise<void> => {
  const { connection, sessionId } = tabPortOf(currentTab(), 'a press');
  for (const type of ['mousePressed', 'mouseReleased']) {
    const event = { type, ...at, button: 'left', clickCount: 1 };
    await connection.send('Input.dispatchMouseEvent', event, sessionId);
  }
};
const press = (form: string, intent: 'save' | 'publish' = 'save'): Promise<void> =>
  currentTab().pointerClick(`#${form} button[value="${intent}"]`);
const busy = (form: string): Promise<unknown> =>
  read(`(() => {
    const f = document.getElementById('${form}');
    return [f.getAttribute('aria-busy'), ...[...f.querySelectorAll('button')].map((b) => b.getAttribute('aria-disabled'))];
  })()`);
const IDLE = [null, null, null];
const BUSY = ['true', 'true', 'true'];
describe.skipIf(noBrowser)('client navigation · one submission is one write', () => {
  useBrowser();
  beforeEach(open, TIMEOUT_MS);

  test(
    'a second press, Enter and the other button while it is in flight store nothing more',
    async () => {
      const release = holdAnswers();
      await type('send');
      await press('send');
      await stored(1);
      expect(await busy('send')).toEqual(BUSY);
      await press('send');
      await press('send', 'publish');
      await read(`document.getElementById('send').elements.title.focus()`);
      await currentTab().press('Enter');
      release();
      await currentTab().waitFor('location.search === "?sent=1"', 'the answer to land');
      expect(writes).toEqual(['/api/send save two\r\nlines']);
      // Sent: the box is empty again, and the next message is a new intent.
      await currentTab().waitFor(`${ELEMENTS('send')}.body.value === ""`, 'the new page');
      expect(await typed('send')).toEqual(EMPTY);
      expect(await busy('send')).toEqual(IDLE);
      await press('send', 'publish');
      await stored(2);
      expect(writes[1]).toBe('/api/send publish ');
    },
    TIMEOUT_MS,
  );

  test(
    'two presses 90 ms apart, the answer already in: still one write',
    async () => {
      // Not held: the redirect is answered at once and the page it names is on its way, or on screen.
      const at = await pointOf('send', 'save');
      await read(`fetch = ((real) => (url, init) =>
      (init?.method === 'POST' ? Promise.resolve() : new Promise((r) => setTimeout(r, 400))).then(() => real(url, init)))(fetch)`);
      await hit(at);
      await stored(1);
      // real-clock: the gap IS the input — a person's double click
      await Bun.sleep(90);
      await hit(at);
      await currentTab().waitFor('location.search === "?sent=1"', 'the answer to land');
      expect(writes).toHaveLength(1);
    },
    TIMEOUT_MS,
  );

  test(
    'a form the browser submits itself: one write too, and Stop gives it back',
    async () => {
      const [save, publish] = [await pointOf('native', 'save'), await pointOf('native', 'publish')];
      // While the browser navigates a tab, DevTools asks its page nothing: the page writes it down.
      await read(`new MutationObserver(() => {
      const f = document.getElementById('native');
      (window.__seen ??= []).push(f.ariaBusy + ' ' + f.querySelector('button').ariaDisabled);
      sessionStorage.setItem('seen', JSON.stringify(window.__seen));
    }).observe(document.getElementById('native'), { attributes: true })`);
      const release = holdAnswers();
      await hit(save);
      await stored(1);
      await hit(save);
      await hit(publish);
      await tabPortOf(currentTab(), 'stop').connection.send(
        'Page.stopLoading',
        {},
        tabPortOf(currentTab(), 'stop').sessionId,
      );
      await currentTab().waitFor(`${FORM('native')}.ariaBusy === null`, 'Stop to release the form');
      expect(writes).toHaveLength(1);
      expect(await read('sessionStorage.getItem("seen")')).toBe('["true true","null null"]');
      release();
      await hit(publish);
      await currentTab().waitFor('location.search === "?sent=1"', 'the answer to land');
      expect(writes).toEqual(['/api/send save ', '/api/send publish ']);
      await read('history.back()');
      await currentTab().waitFor('location.search === ""', 'the page to come back');
      expect(await busy('native')).toEqual(IDLE);
    },
    TIMEOUT_MS,
  );

  test(
    'a form answered with a file is released: the page never left',
    async () => {
      await press('file');
      await stored(1);
      await currentTab().waitFor(
        `${FORM('file')}.ariaBusy === null`,
        'the file to release the form',
      );
      await press('file');
      await stored(2);
    },
    TIMEOUT_MS,
  );

  test(
    'a refusal lands on the form with everything typed in it, but never a password',
    async () => {
      await type('refused');
      await press('refused');
      await currentTab().waitFor('location.search !== ""', 'the refusal to land');
      await currentTab().waitFor(
        'document.activeElement?.name === "title"',
        'the form to be shown',
      );
      expect(await typed('refused')).toEqual(MINE);
      expect(await typed('send')).toEqual(EMPTY);
      expect(await busy('refused')).toEqual(IDLE);
      await press('refused');
      await stored(2);
    },
    TIMEOUT_MS,
  );

  test(
    'a session that ended: the text is there after signing in, for the same person',
    async () => {
      await type('expired');
      await press('expired');
      await currentTab().waitFor('document.title === "Sign in"', 'the sign-in page');
      await currentTab().goto(`${base}/compose`);
      await currentTab().waitFor(
        'document.activeElement?.name === "title"',
        'the form to be shown',
      );
      expect(await typed('expired')).toEqual(MINE);
      // Once: the next visit is a clean form.
      await currentTab().goto(`${base}/compose`);
      await currentTab().waitFor('window.__xNavigation !== undefined', 'the router to start');
      expect(await typed('expired')).toEqual(EMPTY);
    },
    TIMEOUT_MS,
  );

  test(
    'an error page: Back returns to the form as it was typed',
    async () => {
      await type('broken');
      await press('broken');
      await currentTab().waitFor('document.title === "Broken"', 'the error page');
      // Addressed as the form's page: a reload there is a page, not a GET of a POST's address.
      expect(await read('location.pathname')).toBe('/compose');
      await read('history.back()');
      await currentTab().waitFor(
        'document.activeElement?.name === "title"',
        'the form to be shown',
      );
      expect(await typed('broken')).toEqual(MINE);
    },
    TIMEOUT_MS,
  );

  test(
    'offline: the page stays, the form says so, holds everything, and can be sent',
    async () => {
      await type('send');
      await session()?.session.offline(true);
      try {
        await press('send');
        await currentTab().waitFor(
          `${FORM('send')}.querySelector('[role="alert"]')?.textContent === 'Not sent.'`,
          'the form to say it was not sent',
        );
        expect(await busy('send')).toEqual(IDLE);
        expect(await typed('send')).toEqual(['mine', 'two\nlines', 'hunter2', true, 'some']);
      } finally {
        await session()?.session.offline(false);
      }
      await press('send');
      await stored(1);
      await currentTab().waitFor('location.search === "?sent=1"', 'the answer to land');
      expect(writes).toEqual(['/api/send save two\r\nlines']);
    },
    TIMEOUT_MS,
  );

  test(
    'an answer that cannot be shown: the page is loaded again with the text in it',
    async () => {
      await type('send');
      await read(
        `document.querySelector('meta[name="ultimate-navigation-unsent"]').remove();
         fetch = () => Promise.reject(new TypeError('gone')); window.__before = true`,
      );
      await press('send');
      await currentTab().waitFor('window.__before === undefined', 'the page to be loaded again');
      await currentTab().waitFor(
        'document.activeElement?.name === "title"',
        'the form to be shown',
      );
      expect(await typed('send')).toEqual(MINE);
    },
    TIMEOUT_MS,
  );

  test(
    'a modal left half-written opens with the text: Escape and a reload, never its Cancel or a send',
    async () => {
      const openNote = async (): Promise<void> => {
        await currentTab().click('#to-note');
        await shown();
      };
      const shown = (): Promise<unknown> =>
        currentTab().waitFor(`document.querySelector('dialog #note') !== null`, 'the modal');
      const gone = (): Promise<unknown> =>
        currentTab().waitFor(`document.querySelector('dialog') === null`, 'the modal to go');

      await openNote();
      await type('note');
      await currentTab().press('Escape');
      await gone();
      await openNote();
      expect(await typed('note')).toEqual(MINE);

      // The page beneath is loaded again, its modal opened off the URL's hash.
      await read('window.__before = true');
      await read('setTimeout(() => location.reload(), 0)');
      await currentTab().waitFor('window.__before === undefined', 'the page to be loaded again');
      await shown();
      await currentTab().waitFor(`${ELEMENTS('note')}.title.value === "mine"`, 'the text');
      expect(await typed('note')).toEqual(MINE);

      await currentTab().click('#cancel');
      await gone();
      await openNote();
      expect(await typed('note')).toEqual(EMPTY);

      await type('note');
      await press('note');
      await currentTab().waitFor('location.search === "?sent=1"', 'the answer to land');
      await gone();
      expect(writes).toEqual(['/api/send save two\r\nlines']);
      await openNote();
      expect(await typed('note')).toEqual(EMPTY);
    },
    TIMEOUT_MS,
  );

  /** The edit form as it stands: hidden row and version, name, status. */
  const EDITED = `[...document.querySelector('#edit').elements].filter((el) => el.name).map((el) => el.value)`;
  const openRow = async (id: number): Promise<void> => {
    await currentTab().goto(`${base}/edit?id=${String(id)}`);
    await currentTab().waitFor('window.__xNavigation !== undefined', 'the router to start');
  };
  const fillName = (name: string): Promise<unknown> =>
    read(`(() => { ${ELEMENTS('edit')}.name.value = '${name}'; })()`);

  test(
    'text typed into one row is never shown in another, and is there when its own comes back',
    async () => {
      await openRow(1);
      await fillName('Ada Lovelace');
      await session()?.session.offline(true);
      await read(`document.getElementById('edit').requestSubmit()`);
      await currentTab().waitFor(`document.querySelector('[data-x-unsent]') !== null`, 'the line');
      await session()?.session.offline(false);
      await currentTab().click('#other');
      await currentTab().waitFor('location.search === "?id=2"', 'the other row');
      await currentTab().waitFor(`${ELEMENTS('edit')}.id.value === '2'`, 'its form');
      expect(await read(EDITED)).toEqual(['2', '1', 'Bob', 'open']);
      await read('history.back()');
      await currentTab().waitFor(`${ELEMENTS('edit')}.name.value === 'Ada Lovelace'`, 'the text');
      expect(await read(EDITED)).toEqual(['1', '1', 'Ada Lovelace', 'open']);
    },
    TIMEOUT_MS,
  );

  test(
    'refused for a stale version: the form shows what the server has now, and saves that',
    async () => {
      await openRow(1);
      const row = state.rows['1'] ?? expect.unreachable('the fixture has a row 1');
      Object.assign(row, { status: 'closed', version: 2 });
      await fillName('Ada typed');
      await read(`document.getElementById('edit').requestSubmit()`);
      await currentTab().waitFor(`${ELEMENTS('edit')}.version.value === '2'`, 'the refusal');
      expect(await read(EDITED)).toEqual(['1', '2', 'Ada', 'closed']);
      await fillName('Ada typed');
      await read(`document.getElementById('edit').requestSubmit()`);
      await currentTab().waitFor('location.search === "?sent=1"', 'the answer to land');
      expect(writes).toEqual(['1 Ada typed closed']);
    },
    TIMEOUT_MS,
  );

  test(
    'somebody else signs in on this tab: the text is gone, from the page and from the browser',
    async () => {
      await type('broken');
      await press('broken');
      await currentTab().waitFor('document.title === "Broken"', 'the error page');
      const KEPT = `Object.keys(sessionStorage).filter((key) => key.startsWith('x-draft:')).length`;
      expect(await read(KEPT)).toBe(1);
      state.member = 'member:2';
      await currentTab().goto(`${base}/compose`);
      await currentTab().waitFor('window.__xNavigation !== undefined', 'the router to start');
      expect(await typed('broken')).toEqual(EMPTY);
      expect(await read(KEPT)).toBe(0);
    },
    TIMEOUT_MS,
  );

  test(
    'a browser from before `URL.parse`, and one where remembering throws: the form is sent',
    async () => {
      await read('(() => { URL.parse = undefined; })()');
      await type('send');
      await press('send');
      await currentTab().waitFor('location.search === "?sent=1"', 'the answer to land');
      await read(
        `(() => { Storage.prototype.setItem = () => { throw new TypeError('denied'); }; })()`,
      );
      await type('refused');
      await press('refused');
      await stored(2);
      expect(writes).toEqual(['/api/send save two\r\nlines', '/api/refused save two\r\nlines']);
    },
    TIMEOUT_MS,
  );
});
