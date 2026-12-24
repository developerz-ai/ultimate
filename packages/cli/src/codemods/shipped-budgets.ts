// The one way a codemod raises a budget the scaffold wrote: a page still carrying a released block,
// its comment and figure unedited, takes today's block in the page's own indentation and quotes, and
// a page test that pins the old figure moves with it. Any other budget is the author's.

import type { Codemod, CodemodApp, CodemodResult } from './codemod';
import { mergeResults } from './engine-edits';

const NOTHING: CodemodResult = { changed: [], skipped: [] };

/** The `//` lines directly above a page's js budget, and that line, at one indentation. */
const BLOCK = /^([ \t]+)\/\/[^\n]*\n(?:\1\/\/[^\n]*\n)*\1budget: \{ js: (['"])\d+kb\2 \},$/m;
const FIGURE = /js: (['"])(\d+kb)\1/;

const sha256 = (text: string): string => new Bun.CryptoHasher('sha256').update(text).digest('hex');

/** `block`, laid out as `x new` writes it, with its lines at `indent` and its figure in `quote`. */
const styled = (block: string, indent: string, quote: string): string =>
  block
    .replace(/^ {2}/gm, () => indent)
    .replace(FIGURE, (_all, _quote, figure: string) => `js: ${quote}${figure}${quote}`);

const figureOf = (block: string): string => FIGURE.exec(block)?.[2] ?? '';

/** `page` with its released block raised, or undefined when the block is the author's. */
function raise(
  page: string,
  shipped: ReadonlyMap<string, string>,
): { readonly next: string; readonly from: string; readonly to: string } | undefined {
  const found = BLOCK.exec(page);
  if (found === null) return undefined;
  const [block, indent = '', quote = "'"] = found;
  const lines = block.split('\n').map((line) => `  ${line.slice(indent.length)}`);
  // An author's own comment above the scaffold's is not part of what the scaffold wrote.
  for (let first = 0; first < lines.length - 1; first += 1) {
    const held = lines.slice(first).join('\n').replace(FIGURE, "js: '$2'");
    const today = shipped.get(sha256(held));
    if (today === undefined) continue;
    const kept = block.split('\n').slice(0, first);
    const next = [...kept, styled(today, indent, quote)].join('\n');
    return {
      next: page.slice(0, found.index) + next + page.slice(found.index + block.length),
      from: figureOf(held),
      to: figureOf(today),
    };
  }
  return undefined;
}

async function migrate(
  app: CodemodApp,
  path: string,
  shipped: ReadonlyMap<string, string>,
): Promise<CodemodResult> {
  const page = await app.read(path);
  const raised = page === undefined ? undefined : raise(page, shipped);
  if (raised === undefined) return NOTHING;
  await app.write(path, raised.next);
  // The scaffold's page test pinned the figure: it moves with the page, or the unit step goes red.
  const testPath = path.replace(/page\.tsx$/, 'page.test.ts');
  const test = await app.read(testPath);
  const moved = test?.replace(
    /(expect\(page\.config\.budget\.js\)\.toBe\((['"]))(\d+kb)(?=\2\))/g,
    (all, head: string, _quote, figure: string) =>
      figure === raised.from ? head + raised.to : all,
  );
  if (moved === undefined || moved === test) return { changed: [path], skipped: [] };
  await app.write(testPath, moved);
  return { changed: [path, testPath], skipped: [] };
}

/** `shipped`: the sha256 of each released block, as `x new` laid it out, and today's block for it. */
export const raiseShippedBudgets =
  (shipped: ReadonlyMap<string, string>): Codemod['run'] =>
  async (app) => {
    const results: CodemodResult[] = [];
    for (const path of await app.glob('apps/*/{app,site}/**/page.tsx')) {
      results.push(await migrate(app, path, shipped));
    }
    return mergeResults(results);
  };
