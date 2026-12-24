// major 32: Solid 2 lands a signal write on the next microtask, so the offline shape's write e2e —
// which typed and clicked Save in one browser turn — submitted the fields still empty. The click
// moves to a turn of its own, as a reader's is; a suite the author rewrote is reported, not edited.

import type { Codemod, CodemodResult } from './codemod';

const PATH = 'apps/web/app/posts/offline-write.e2e.test.ts';

const BEFORE = `        price.value = '3.50';
        price.dispatchEvent(new Event('input', { bubbles: true }));
        document.querySelector<HTMLButtonElement>('[data-x-island] form button')?.click();
        return true;
      });`;

const AFTER = `        price.value = '3.50';
        price.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      });
      // The click in a turn of its own, as a reader's is: Solid 2 lands a signal write on the next
      // microtask, so a submit in the same turn as the typing read the fields still empty.
      await page.evaluate(() => {
        document.querySelector<HTMLButtonElement>('[data-x-island] form button')?.click();
        return true;
      });`;

export const codemod: Codemod = {
  id: 'solid-2-offline-e2e',
  since: '32.0.0',
  summary:
    "the offline shape's write e2e clicks Save in a turn of its own, after Solid 2 lands the typing",
  async run(app): Promise<CodemodResult> {
    const suite = await app.read(PATH);
    if (suite === undefined || suite.includes(AFTER)) return { changed: [], skipped: [] };
    if (!suite.includes(BEFORE)) {
      // The offline shape's own suite, edited: the click is the author's to move.
      return /['"]\[data-x-island\] form button['"]/.test(suite)
        ? {
            changed: [],
            skipped: [
              {
                path: PATH,
                reason:
                  "Solid 2 lands a signal write on the next microtask: click Save in a page.evaluate of its own, after the one that types — a click in the typing's turn submits the fields empty",
              },
            ],
          }
        : { changed: [], skipped: [] };
    }
    await app.write(PATH, suite.replace(BEFORE, AFTER));
    return { changed: [PATH], skipped: [] };
  },
};
