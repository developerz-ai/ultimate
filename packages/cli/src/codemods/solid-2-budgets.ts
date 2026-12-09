// major 32: Solid 2's runtime is larger than 1.9's, and every island carries it: the scaffold's
// resource page and the offline shape's /posts measure past the budgets `x new` wrote. A page that
// still carries the scaffold's own budget block, its measurement unedited, takes today's block and
// its test today's figure; a budget the author wrote, or raised past it, is the author's.

import { RESOURCE_PAGE_BUDGET, RESOURCE_PAGE_MEASURED } from '../templates/resource-page';
import { OFFLINE_BUDGET } from '../templates/shapes/offline';
import type { Codemod, CodemodApp, CodemodResult } from './codemod';
import { mergeResults } from './engine-edits';

const NOTHING: CodemodResult = { changed: [], skipped: [] };

/** The resource page's block as every 31.x `x new` and `x g resource` wrote it, any figure. */
const RESOURCE_BLOCK =
  /^ {2}\/\/ measured: [\d,]+ B \(`x build --target static`, Bun [\d.]+\) — the form island and the\n {2}\/\/ `visible` runtime\. why: the form is Solid, @ultimat3\/ui's Form\/Input\/Button and the transport\.\n {2}\/\/ A raise states its own measured bytes and why here, in the same diff \(`X_BUDGET_EXCEEDED`\)\.\n {2}budget: \{ js: '(\d+)kb' \},$/m;

/** The offline shape's /posts block: its measurement and every raise the scaffold wrote below. */
const OFFLINE_BLOCK =
  /^ {2}\/\/ measured: [\d,]+ B \(`bunx x verify --only budgets`[^\n]*— the page boot\n(?: {2}\/\/[^\n]*\n)*? {2}budget: \{ js: '(\d+)kb' \},$/m;

const RESOURCE_TODAY = [
  `  // measured: ${RESOURCE_PAGE_MEASURED} (\`x build --target static\`, Bun 1.4.4) — the form island and the`,
  "  // `visible` runtime. why: the form is Solid, @ultimat3/ui's Form/Input/Button and the transport.",
  '  // A raise states its own measured bytes and why here, in the same diff (`X_BUDGET_EXCEEDED`).',
  `  budget: { js: '${RESOURCE_PAGE_BUDGET}' },`,
].join('\n');

const kb = (budget: string): number => Number(/^(\d+)kb$/.exec(budget)?.[1] ?? Number.NaN);
const OFFLINE_TODAY_KB = /budget: \{ js: '(\d+kb)' \}/.exec(OFFLINE_BUDGET)?.[1] ?? '';

/** The block `page` carries, swapped for today's — only when today's is the larger budget. */
function raise(
  page: string,
): { readonly next: string; readonly from: string; readonly to: string } | undefined {
  for (const [block, today, to] of [
    [OFFLINE_BLOCK, OFFLINE_BUDGET, OFFLINE_TODAY_KB],
    [RESOURCE_BLOCK, RESOURCE_TODAY, RESOURCE_PAGE_BUDGET],
  ] as const) {
    const found = block.exec(page);
    if (found === null) continue;
    const from = `${found[1]}kb`;
    if (kb(from) >= kb(to)) return undefined;
    return { next: page.replace(block, () => today), from, to };
  }
  return undefined;
}

async function migrate(app: CodemodApp, path: string): Promise<CodemodResult> {
  const page = await app.read(path);
  if (page === undefined) return NOTHING;
  const raised = raise(page);
  if (raised === undefined) return NOTHING;
  await app.write(path, raised.next);
  const changed = [path];
  // The scaffold's page test pins the figure: it moves with the page, or the unit step goes red.
  const testPath = path.replace(/page\.tsx$/, 'page.test.ts');
  const test = await app.read(testPath);
  const pinned = `expect(page.config.budget.js).toBe('${raised.from}');`;
  if (test?.includes(pinned) === true) {
    await app.write(
      testPath,
      test.replace(pinned, `expect(page.config.budget.js).toBe('${raised.to}');`),
    );
    changed.push(testPath);
  }
  return { changed, skipped: [] };
}

export const codemod: Codemod = {
  id: 'solid-2-budgets',
  since: '32.0.0',
  summary:
    "the scaffold's resource page and offline /posts budgets rise to the bytes Solid 2 measures",
  async run(app) {
    const results: CodemodResult[] = [];
    for (const path of await app.glob('apps/*/{app,site}/**/page.tsx'))
      results.push(await migrate(app, path));
    return mergeResults(results);
  },
};
