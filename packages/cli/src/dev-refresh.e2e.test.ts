// An open tab under a real `x dev`, in a real Chrome: a save reaches it with nobody touching the
// browser. One supervised server and one browser for the file, and the tests run in order: each
// leaves the page green for the next. The clock and the failures are `dev-refresh-script.test.ts`'s.
//
// slow: six boots of `x dev`, one per save that restarts it, which are what the tab must survive.
//
//   bun test ./packages/cli/src/dev-refresh.e2e.test.ts
//
// Skips with no browser on the machine, and refuses to where `E2E_BROWSER_REQUIRED=1` promised one.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { rm } from 'node:fs/promises'; // why: Bun has no recursive remove, only a per-file delete.
// why: Bun exposes no path-join primitive; Bun.file and import() take one already joined.
import { join } from 'node:path';
import { findChrome } from '@ultimat3/scraping/cdp';
import type { E2eBrowser } from '@ultimat3/testing';
import { allowHost, E2E_BROWSER_OPEN_MS, openE2eBrowser } from '@ultimat3/testing';
import { descendantsOf, leftovers, pump, reap, waitFor } from './dev-live-fixture';
import { E2E_RUN_ENV, REFRESH_STREAMS } from './dev-refresh';
import { REFRESH_EVENTS_PATH } from './dev-refresh-script';
import { errorPageSource } from './error-pages';
import { processRoot } from './process-root-fixture';

const ROOT = processRoot(join(import.meta.dir, '..', '.dev-refresh-fixture'));
const BIN = join(import.meta.dir, 'bin.ts');
/** A boot of embedded Postgres, the queue and the HTTP role, twice where a save restarts it. */
const SHOWN_MS = 90_000;
const TEST_MS = SHOWN_MS * 3;

const NOTE = 'apps/web/app/greet/note.tsx';
const SHEET = 'apps/web/app/greet/note.module.scss';
const SERVICE = 'apps/web/app/greet/service.ts';
const CATALOG = 'packages/i18n/catalogs/en.json';
const PAGE = 'apps/web/app/greet/page.tsx';
const MOVED = 'apps/web/app/moved/page.tsx';

const note = (text: string): string => `import styles from './note.module.scss';
export function Note() {
  return <p id="note" class={styles['note']}>${text}</p>;
}
`;

const catalog = (hail: string): string => `${JSON.stringify({ greet: { hail } })}\n`;

const FILES: Readonly<Record<string, string>> = {
  'package.json': JSON.stringify({ name: 'dev-refresh-fixture', version: '1.0.0' }),
  // Its own repository, so the watcher's ignore walk stops here (see `cmd-dev-fixture.ts`).
  '.git/HEAD': 'ref: refs/heads/main\n',
  'app.config.ts': `import { defineConfig } from '@ultimat3/core';
export const config = defineConfig({ name: 'dev-refresh-fixture' });
`,
  [NOTE]: note('note one'),
  [SHEET]: '.note { color: rgb(1, 1, 1); }\n',
  [SERVICE]: `export const greeting = (): string => 'greeting one';
`,
  [CATALOG]: catalog('hail one'),
  'packages/i18n/src/index.ts': `import { defineCatalogs, useI18n } from '@ultimat3/i18n';
import en from '../catalogs/en.json';
export const catalogs = defineCatalogs({ default: 'en', locales: { en } });
export const useT = () => useI18n<typeof en>();
`,
  'apps/web/app/greet/queries.ts': `import { allow } from '@ultimat3/policy';
import { from, query, t } from '@ultimat3/query';
import { greeting } from './service';
export const greetingRead = query({
  input: t.object({}),
  policy: allow('public'),
  sql: () => from<{ id: string; text: string }>('greetings', () => [{ id: '1', text: greeting() }]).orderBy('id'),
});
`,
  [errorPageSource(404)]: '<!doctype html><title>Gone</title><h1 id="gone">Gone fishing</h1>',
  [PAGE]: `import { defineRoute } from '@ultimat3/render';
import { useT } from '../../../../packages/i18n/src/index';
import { Note } from './note';
import { greetingRead } from './queries';
export const config = defineRoute({
  render: 'ssr',
  hydrate: 'never',
  offline: 'runtime',
  budget: { js: '0kb' },
  load: () => greetingRead({}),
  meta: () => ({ title: 'Greet', description: 'A page whose parts are edited while a tab shows it' }),
});
export function Page(props: { readonly data: readonly { readonly text: string }[] }) {
  const t = useT();
  return (
    <main>
      <p id="hail">{t('greet.hail')}</p>
      <h1 id="greeting">{props.data[0]?.text}</h1>
      <Note />
      <form><label>Draft <input id="draft" name="draft" /></label></form>
      <div id="rich" role="textbox" aria-label="Rich" contenteditable="true">a sentence</div>
      <dialog id="sure"><label>Name <input id="name" name="name" value="Ada" /></label></dialog>
      <dialog id="edit"><p>Under the other one, and after it in the page</p></dialog>
    </main>
  );
}
`,
};

const noBrowser =
  (await findChrome(process.env)) === undefined && process.env['E2E_BROWSER_REQUIRED'] !== '1';

describe.skipIf(noBrowser)('a save reaches the open tab', () => {
  let child: ReturnType<typeof spawnDev> | undefined;
  let browser: E2eBrowser | undefined;
  let url = '';
  const started = new Set<number>();

  const spawnDev = () => {
    // Neither may ride in from the shell or the gate: each one switches the refresh off.
    const { BUILD_ID: _stamp, [E2E_RUN_ENV]: _run, ...env } = Bun.env;
    return Bun.spawn(['bun', BIN, 'dev', '--port', '0'], {
      cwd: ROOT,
      env: { ...env, METRICS_PORT: '0' },
      stdout: 'pipe',
      stderr: 'pipe',
    });
  };
  let printed: { seen: () => string } = { seen: () => '' };

  const save = (file: string, contents: string): Promise<number> =>
    Bun.write(join(ROOT, file), contents);
  const page = () => browser?.page ?? expect.unreachable('no browser');
  /** Waits for `expression` in the tab, which nothing but `x dev` moves. */
  const shows = (expression: string, what: string): Promise<void> =>
    page().waitFor(expression, what, SHOWN_MS);
  const text = (id: string, value: string): string =>
    `document.getElementById('${id}')?.textContent === '${value}'`;
  /** A mark a refresh takes away: what tells a page that stayed from one that came back the same. */
  const mark = () => page().evaluate('window.__stayed = true');
  const stayed = 'window.__stayed === true';

  beforeAll(async () => {
    await rm(ROOT, { recursive: true, force: true });
    for (const [path, contents] of Object.entries(FILES)) await save(path, contents);
    child = spawnDev();
    printed = pump(child.stdout);
    const ready = await waitFor(printed, 'dev ready on ');
    url = /dev ready on (\S+)/.exec(ready)?.[1] ?? expect.unreachable(`no url in ${ready}`);
    for (const pid of descendantsOf(child.pid)) started.add(pid);
    allowHost(new URL(url).host);
    browser = await openE2eBrowser();
    await page().goto(`${url}/greet`);
  }, E2E_BROWSER_OPEN_MS + SHOWN_MS);

  afterAll(async () => {
    try {
      await browser?.close();
      if (child !== undefined) {
        for (const pid of descendantsOf(child.pid)) started.add(pid);
        child.kill('SIGINT');
        expect(await child.exited).toBe(0);
      }
    } finally {
      await reap([...(child === undefined ? [] : [child.pid]), ...started]);
      await rm(ROOT, { recursive: true, force: true });
      const port = url === '' ? undefined : Number(new URL(url).port);
      expect(await leftovers(ROOT, port)).toEqual({ pids: [], port: false });
    }
  }, E2E_BROWSER_OPEN_MS + SHOWN_MS);

  test(
    'a component, then its stylesheet, whose class names move with it',
    async () => {
      await save(NOTE, note('note two'));
      await shows(text('note', 'note two'), 'the edited component');
      expect(printed.seen()).toContain('1 open tab(s) told to refresh');
      await save(SHEET, '.note { color: rgb(2, 2, 2); }\n');
      await shows(
        `getComputedStyle(document.getElementById('note')).color === 'rgb(2, 2, 2)'`,
        'the edited stylesheet',
      );
    },
    TEST_MS,
  );

  test(
    'a string in a catalog',
    async () => {
      await shows(text('hail', 'hail one'), 'the string as it was');
      await save(CATALOG, catalog('hail two'));
      await shows(text('hail', 'hail two'), 'the edited string');
    },
    TEST_MS,
  );

  test(
    'a service under a query, which restarts the server',
    async () => {
      await save(SERVICE, (FILES[SERVICE] ?? '').replace('one', 'two'));
      await shows(text('greeting', 'greeting two'), 'the edited service, from a fresh process');
    },
    TEST_MS,
  );

  test(
    'not a file that does not parse: the page stays until the save that repairs it',
    async () => {
      await mark();
      const before = printed.seen().length;
      await save(NOTE, 'export function Note() {\n  const x = ;\n}\n');
      await waitFor({ seen: () => printed.seen().slice(before) }, 'dev ready on ');
      // A stream beside the page's own, up to the server's next beat: by then the page has long
      // found the red process too, and heard the same verdict.
      const verdict = await page().evaluate(`new Promise((done) => {
        const stream = new EventSource('${REFRESH_EVENTS_PATH}');
        let said;
        stream.addEventListener('page', (event) => { said = event.data; });
        stream.addEventListener('beat', () => { stream.close(); done(said); });
      })`);
      expect(verdict).toContain('"ready":false');
      expect(await page().evaluate(stayed)).toBe(true);
      expect(await page().evaluate(text('note', 'note two'))).toBe(true);
      // Reloaded by hand, the tab shows the overlay: it leaves it by itself all the same.
      await page().evaluate('location.reload()');
      await shows(`document.title.startsWith('X_')`, 'the error overlay');

      await save(NOTE, note('note three'));
      await shows(text('note', 'note three'), 'the repaired component');
    },
    TEST_MS,
  );

  test(
    'a page the save broke shows its error, and comes back with the repair',
    async () => {
      await save(NOTE, `export function Note(): never {\n  throw new TypeError('late');\n}\n`);
      await shows(`document.title.startsWith('X_')`, 'the error overlay');
      await save(NOTE, note('note four'));
      await shows(text('note', 'note four'), 'the repaired page');
    },
    TEST_MS,
  );

  test(
    'a page that moved to another address leaves the 404 of the app, which goes when it is back',
    async () => {
      await rm(join(ROOT, PAGE));
      await save(MOVED, (FILES[PAGE] ?? '').replaceAll("'./", "'../greet/"));
      await shows(text('gone', 'Gone fishing'), 'the 404 page of the app');
      await save(PAGE, FILES[PAGE] ?? '');
      await shows(text('note', 'note four'), 'the page, back');
    },
    TEST_MS,
  );

  test(
    'typed text is not lost: the tab asks, and refreshes on the click',
    async () => {
      await page().evaluate(`document.getElementById('draft').focus()`);
      for (const key of ['a', 'b', 'c']) await page().press(key);
      await save(NOTE, note('note five'));
      await shows(`document.querySelector('[data-x-dev-refresh] button') !== null`, 'the bar');
      expect(await page().evaluate(`document.getElementById('draft').value`)).toBe('abc');
      expect(await page().evaluate(text('note', 'note four'))).toBe(true);
      await page().click('[data-x-dev-refresh] button');
      await shows(text('note', 'note five'), 'the refreshed page');
    },
    TEST_MS,
  );

  test(
    'text in a closed shadow root is not lost either, though the page cannot read it',
    async () => {
      await page().evaluate(`(() => {
        const host = document.body.appendChild(document.createElement('div'));
        const inner = host.attachShadow({ mode: 'closed' }).appendChild(document.createElement('input'));
        inner.focus();
      })()`);
      await page().press('a');
      await save(NOTE, note('note five, again'));
      await shows(`document.querySelector('[data-x-dev-refresh] button') !== null`, 'the bar');
      expect(await page().evaluate(text('note', 'note five'))).toBe(true);
      await page().click('[data-x-dev-refresh] button');
      await shows(text('note', 'note five, again'), 'the refreshed page');
    },
    TEST_MS,
  );

  test(
    'a prefilled field that was emptied in a dialog: the bar outlives the dialog',
    async () => {
      const bar = `document.querySelector('[data-x-dev-refresh]')?.parentNode`;
      await page().evaluate(
        `document.getElementById('edit').showModal(); document.getElementById('sure').showModal(); document.getElementById('name').select()`,
      );
      await page().press('Backspace');
      expect(await page().evaluate(`document.getElementById('name').value`)).toBe('');
      await save(NOTE, note('note six'));
      await shows(`${bar} === document.getElementById('sure')`, 'the bar in the dialog on top');
      expect(await page().evaluate(text('note', 'note five, again'))).toBe(true);
      await page().evaluate(`document.getElementById('sure').close()`);
      await shows(`${bar} === document.getElementById('edit')`, 'the bar in the one under it');
      await page().evaluate(`document.getElementById('edit').close()`);
      await shows(`${bar} === document.body`, 'the bar in the page');
      await page().click('[data-x-dev-refresh] button');
      await shows(text('note', 'note six'), 'the refreshed page');
    },
    TEST_MS,
  );

  test(
    'bold in an editable element is an edit too, though its text is the same',
    async () => {
      const rich = `document.getElementById('rich')`;
      await page().evaluate(`${rich}.focus(); getSelection().selectAllChildren(${rich})`);
      await page().press('Control+b');
      expect(await page().evaluate(`${rich}.innerHTML`)).toBe('<b>a sentence</b>');
      await save(NOTE, note('note seven'));
      await shows(`document.querySelector('[data-x-dev-refresh] button') !== null`, 'the bar');
      expect(await page().evaluate(text('note', 'note six'))).toBe(true);
      // Taken back, it holds what it held: the next save refreshes the tab with no click.
      await page().press('Control+b');
      expect(await page().evaluate(`${rich}.innerHTML`)).toBe('a sentence');
      await save(NOTE, note('note eight'));
      await shows(text('note', 'note eight'), 'the refreshed page');
    },
    TEST_MS,
  );

  test(
    'eight tabs: no page waits for a connection, and each shows the save once it is looked at',
    async () => {
      const session = browser?.session ?? expect.unreachable('no browser');
      const tabs = [page()];
      while (tabs.length < 8) {
        const tab = await session.newTab();
        await tab.goto(`${url}/greet`);
        tabs.push(tab);
      }
      // Six streams would hold every connection HTTP/1.1 gives this host, and these would hang.
      expect(tabs.length).toBeGreaterThan(REFRESH_STREAMS + 3);
      const answered = await Promise.all(
        tabs.map((tab) => tab.evaluate(`fetch('/greet').then((answer) => answer.status)`)),
      );
      expect(answered).toEqual(tabs.map(() => 200));

      await save(NOTE, note('note nine'));
      // The last tab is the one in front; closing it brings the one before it there.
      for (const tab of tabs.toReversed()) {
        await tab.waitFor(text('note', 'note nine'), 'the edited component', SHOWN_MS);
        if (tab !== page()) await tab.close();
      }
    },
    TEST_MS,
  );
});
