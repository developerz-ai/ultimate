// `/errors/X_DB_DRIFT`: the row's cause on the page, the code as the title, 0 KB.
import { expect, renderRoute, unitTest } from '@ultimat3/testing';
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

// The wiki decides whether any code has two rows today, so the page is handed one that has.
unitTest('a code with two rows shows both, each under its own section', async () => {
  const row = (title: string, cause: string) => ({
    section: { title, url: `/${title}` },
    cells: [{ label: 'Typical cause', markdown: cause }],
  });
  const load = async () => ({
    code: 'X_TWICE',
    url: '/errors/X_TWICE',
    rows: [row('first-owner', 'seen from the one side'), row('second-owner', 'and from the other')],
  });
  const view = await renderRoute(
    { ...page, config: { ...page.config, load } },
    { url: 'https://example.test/errors/X_TWICE', params: { code: 'X_TWICE' } },
  );
  const sections = view.html.split(/<section\b/).slice(1);
  expect(sections).toHaveLength(2);
  expect(sections[0]).toContain('href="/first-owner"');
  expect(sections[0]).toContain('seen from the one side');
  expect(sections[1]).toContain('href="/second-owner"');
  expect(sections[1]).toContain('and from the other');
});

unitTest('a code with no page is X_NOT_FOUND', async () => {
  await expect(
    renderRoute(page, { url: 'https://example.test/errors/X_NOPE', params: { code: 'X_NOPE' } }),
  ).rejects.toMatchObject({ code: 'X_NOT_FOUND' });
});
