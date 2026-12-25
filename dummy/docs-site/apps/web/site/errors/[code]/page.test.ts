// `/errors/X_DB_DRIFT`: the row's cause on the page, the code as the title, 0 KB.
import { expect, renderRoute, unitTest } from '@ultimat3/testing';
import { docsCorpus } from '../../../shared/docs';
import * as page from './page';

unitTest('every code is prerendered; a page carries its row cells and its section', async () => {
  const codes = await page.config.prerender?.();
  expect(codes).toContain('X_DB_DRIFT');
  const view = await renderRoute(page, {
    url: 'https://example.test/errors/X_DB_DRIFT',
    params: { code: 'X_DB_DRIFT' },
  });
  expect(view.meta.title).toBe('X_DB_DRIFT');
  expect(view.meta.description?.startsWith('X_DB_DRIFT: ')).toBe(true);
  expect(view.text).toContain('Typical cause');
  expect(view.text).toContain('schema differs from migrations');
  // The row's own page of the split reference: db's codes live on `/error-codes-db`.
  expect(view.html).toContain('href="/error-codes-db"');
  expect(view.islands).toEqual([]);
});

// The wiki decides whether any code has two rows today, so the page is asked with the one that has most.
unitTest('a code page has a section for each of its rows', async () => {
  const [most] = [...(await docsCorpus()).codes].sort((a, b) => b.rows.length - a.rows.length);
  if (most === undefined) expect.unreachable('the wiki documents no code');
  const view = await renderRoute(page, {
    url: `https://example.test/errors/${most.code}`,
    params: { code: most.code },
  });
  expect(most.rows.length).toBeGreaterThan(0);
  expect(view.html.match(/<section\b/g)?.length).toBe(most.rows.length);
});

unitTest('a code with no page is X_NOT_FOUND', async () => {
  await expect(
    renderRoute(page, { url: 'https://example.test/errors/X_NOPE', params: { code: 'X_NOPE' } }),
  ).rejects.toMatchObject({ code: 'X_NOT_FOUND' });
});
