// major 32: Solid 2's runtime is larger than 1.9's, and every island carries it: the scaffold's
// resource page and the offline shape's /posts measure past the budgets `x new` wrote. A page that
// still carries the scaffold's own budget block, its measurement unedited, takes today's block and
// its test today's figure; a budget the author wrote, or raised past it, is the author's.

import { RESOURCE_PAGE_BUDGET, RESOURCE_PAGE_BUDGET_BLOCK } from '../templates/resource-page';
import { OFFLINE_BUDGET } from '../templates/shapes/offline';
import type { Codemod, CodemodApp, CodemodResult } from './codemod';
import { mergeResults } from './engine-edits';

const NOTHING: CodemodResult = { changed: [], skipped: [] };

// Full rendered blocks from the first 31.x tags with each measurement, including each raise.
const SHIPPED = new Map([
  ['047565f08c6b9f176608f1f30e6cbd965195fbf5b6ba9d13fd8a44e992b07319', '66kb'], // v31.0.0
  ['c76a4fd927dc2a62938fd30f3a99723b9e9e0b7635f40d045c04a6e870fb6f17', '155kb'], // v31.38.0
  ['dce1e46f7b866411d9afb898a705f4fb183c9c48c9a4e8b1c5c563390efc5686', '156kb'], // v31.44.0
  ['82652f6304cd8133dc1988b6da90df1e6358c9c87711b6af47d614c7985ecac5', '157kb'], // v31.52.0
]);
const BLOCK = /^ {2}\/\/ measured: [^\n]*\n(?: {2}\/\/[^\n]*\n)* {2}budget: \{ js: '\d+kb' \},$/m;
const OFFLINE_TODAY_KB = /budget: \{ js: '(\d+kb)' \}/.exec(OFFLINE_BUDGET)?.[1] ?? '';

function raise(
  page: string,
): { readonly next: string; readonly from: string; readonly to: string } | undefined {
  const newline = page.includes('\r\n') ? '\r\n' : '\n';
  const source = page.replaceAll('\r\n', '\n');
  const found = BLOCK.exec(source);
  if (found === null) return undefined;
  const from = SHIPPED.get(new Bun.CryptoHasher('sha256').update(found[0]).digest('hex'));
  if (from === undefined) return undefined;
  const offline = from !== '66kb';
  const today = offline ? OFFLINE_BUDGET : RESOURCE_PAGE_BUDGET_BLOCK;
  return {
    next: source.replace(BLOCK, () => today).replaceAll('\n', newline),
    from,
    to: offline ? OFFLINE_TODAY_KB : RESOURCE_PAGE_BUDGET,
  };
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
