// The lines of `@ultimat3/ui`'s tables in a real Chrome (#1882): a card draws none under its tick
// box, pinned first column or not, and the last row of a table draws none under a row header. Both
// were one selector short, which only a browser's cascade shows.
// Skips with no Chrome, unless E2E_BROWSER_REQUIRED=1.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
// why: Bun exposes no path API — nothing native joins paths.
import { join } from 'node:path';
import type { SleepClock } from '@ultimat3/core';
import { compileStylesheet } from '@ultimat3/render/server';
import { findChrome } from '@ultimat3/scraping/cdp';
import { E2E_BROWSER_OPEN_MS } from '@ultimat3/testing';
import type { ShotSession } from '../src/browser-launcher-port';
import { cdpShotDriver } from '../src/cdp-shot-driver';

const UI = join(import.meta.dir, '..', '..', 'ui', 'src');

/** A sheet as an app's build compiles it: the scoped class names, and the CSS that uses them. */
const sheet = async (path: string) => {
  const file = join(UI, path);
  return compileStylesheet(file, await Bun.file(file).text());
};

const [theme, plain, data] = await Promise.all([
  sheet('tokens/theme.scss'),
  sheet('components/Table.module.scss'),
  sheet('components/DataTable.module.scss'),
]);

const named = (classes: Readonly<Record<string, string>>, name: string): string =>
  classes[name] ?? expect.unreachable(`the sheet declares no .${name}`);
const t = (name: string): string => named(plain.classes, name);
const d = (name: string): string => named(data.classes, name);

/** What `DataTable` writes for a selectable list; `pinned` is `stickyFirstColumn`. */
const cards = (id: string, pinned: boolean): string => `
<div class="${d('wrap')}" data-narrow="cards"><div class="${t('scroller')}">
  <table id="${id}" class="${t('table')} ${t('density-comfortable')}"${pinned ? ' data-sticky-first=""' : ''}>
    <thead class="${d('head')}" data-controls=""><tr>
      <th class="${d('select')}"><input type="checkbox"></th><th class="${d('heading')}">Name</th>
    </tr></thead>
    <tbody class="${d('body')}">${['a', 'b']
      .map(
        (row) => `<tr class="${d('row')}">
      <td class="${d('select')}"><input type="checkbox"></td><td class="${d('cell')}">${row}</td>
    </tr>`,
      )
      .join('')}</tbody>
  </table>
</div></div>`;

const BODY = `${cards('cards', false)}${cards('pinned', true)}
<table id="plain" class="${t('table')} ${t('density-comfortable')}"><tbody>
  <tr><th scope="row">first</th><td>1</td></tr>
  <tr><th scope="row">last</th><td>2</td></tr>
</tbody></table>`;

/** Every cell of each table: its four border widths and paddings, as the cascade settled them. */
const MEASURE = `JSON.stringify(Object.fromEntries(['cards', 'pinned', 'plain'].map((id) => [
  id,
  [...document.querySelectorAll('#' + id + ' tr')].map((row) => [...row.children].map((cell) => {
    const style = getComputedStyle(cell);
    return { border: style.borderWidth, below: style.borderBottomWidth, padding: style.padding, position: style.position };
  })),
])))`;

interface Cell {
  readonly border: string;
  readonly below: string;
  readonly padding: string;
  readonly position: string;
}

const clock: SleepClock = {
  now: () => new Date(),
  monotonic: () => performance.now(),
  // real-clock: the shot driver's waits are on Chrome's time, another process's.
  sleep: (ms) => Bun.sleep(ms),
};

const chrome = await findChrome(process.env);
const SHOT_TIMEOUT_MS = 20_000;
/** The open's designed budget, then its eight calls, the size, the `goto` and the read. */
const HOOK_TIMEOUT_MS = E2E_BROWSER_OPEN_MS + 11 * SHOT_TIMEOUT_MS;
const required = process.env['E2E_BROWSER_REQUIRED'] === '1';

describe.skipIf(chrome === undefined && !required)('the lines of a table at 390px', () => {
  let server: ReturnType<typeof Bun.serve> | undefined;
  let session: ShotSession | undefined;
  let tables: Readonly<Record<string, readonly (readonly Cell[])[]>> = {};

  beforeAll(async () => {
    const css = [theme, plain, data].map((one) => one.css).join('\n');
    const document = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width"><style>${css}</style></head><body>${BODY}</body></html>`;
    server = Bun.serve({
      port: 0,
      fetch: () => new Response(document, { headers: { 'content-type': 'text/html' } }),
    });
    if (chrome === undefined) expect.unreachable('E2E_BROWSER_REQUIRED=1 and no Chrome was found');
    const driver = cdpShotDriver({
      executablePath: chrome,
      viewport: { width: 390, height: 900 },
    });
    session = await driver.open({
      name: 'ui table lines',
      rules: { allowHosts: ['localhost'] },
      clock,
      timeoutMs: SHOT_TIMEOUT_MS,
    });
    await session.page.goto(`http://localhost:${String(server.port)}/`);
    await session.page.waitFor('#plain', { state: 'attached' });
    tables = JSON.parse(String(await session.page.evaluate(MEASURE)));
  }, HOOK_TIMEOUT_MS);

  // THE close: the connection, the Chrome process and its profile directory.
  afterAll(async () => {
    await session?.close();
    server?.stop(true);
  }, E2E_BROWSER_OPEN_MS);

  const rows = (id: string): readonly (readonly Cell[])[] =>
    tables[id] ?? expect.unreachable(`no table measured for #${id}`);

  test.each(['cards', 'pinned'])(
    '%s: the tick box`s cell is as bare as the ones beside it',
    (id) => {
      const boxes = rows(id).map((row) => row[0]);
      expect(boxes).toHaveLength(3);
      for (const box of boxes) {
        expect(box).toEqual({ border: '0px', below: '0px', padding: '0px', position: 'static' });
      }
    },
  );

  test('a row header keeps its line between rows and drops it on the last one', () => {
    expect(rows('plain').map((row) => row.map((cell) => cell.below))).toEqual([
      ['1px', '1px'],
      ['0px', '0px'],
    ]);
  });
});
