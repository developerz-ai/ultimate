// 32.1.0: lifts an app's `agentsMdMaxBytes` from a figure the framework wrote (the 12,000 B default,
// none declared, or 31.53.0's 13,120 B) to 13,740 B, so `docs-shipped-guards-promoted`'s five rows
// fit — it runs after this one, and refuses a row past the budget. An author's own figure stays, and
// so does one those rows already fit under: a brief of 12,434 B was offered 13,740 on every hop.

import { AGENTS_MD_MAX_BYTES } from '@ultimat3/manifest';
import { VERIFY_FLOOR_FILE } from '../verify-floor';
import { AGENTS_MD_BUDGET_31_53 } from './agents-md-budget';
import type { Codemod, CodemodApp } from './codemod';
import { codemod as promotedRows } from './docs-shipped-guards-promoted';
import { appLineWidth } from './filtered-write-chain-ast';
import { printJson } from './json-layout';

/** The scaffold's budget as of 32.1.0, which this hop writes: frozen, as every hop's figure is. */
export const AGENTS_MD_BUDGET_32_1 = 13_740;

/** The figures an app holds only because the framework wrote them. */
const FRAMEWORK_WROTE: readonly unknown[] = [
  undefined,
  AGENTS_MD_MAX_BYTES,
  AGENTS_MD_BUDGET_31_53,
];

/** Whether the rows go in with `floor` as `x.verify.json`. Asked, never written. */
async function rowsGoIn(app: CodemodApp, floor: string): Promise<boolean> {
  const asked: CodemodApp = {
    ...app,
    read: (path) => (path === VERIFY_FLOOR_FILE ? Promise.resolve(floor) : app.read(path)),
    write: () => Promise.resolve(),
  };
  return (await promotedRows.run(asked)).changed.length > 0;
}

export const codemod: Codemod = {
  id: 'agents-md-budget-promoted',
  since: '32.1.0',
  summary: `x.verify.json agentsMdMaxBytes ${String(AGENTS_MD_BUDGET_32_1)}, the budget the promoted guard rows need (was ${String(AGENTS_MD_BUDGET_31_53)})`,
  async run(app) {
    const source = await app.read(VERIFY_FLOOR_FILE);
    if (source === undefined) return { changed: [], skipped: [] };
    let floor: unknown;
    try {
      floor = JSON.parse(source);
    } catch {
      return {
        changed: [],
        skipped: [
          {
            path: VERIFY_FLOOR_FILE,
            reason: `${VERIFY_FLOOR_FILE} does not parse: fix it, then set "agentsMdMaxBytes": ${String(AGENTS_MD_BUDGET_32_1)} by hand`,
          },
        ],
      };
    }
    if (typeof floor !== 'object' || floor === null || Array.isArray(floor)) {
      return { changed: [], skipped: [] };
    }
    if (!FRAMEWORK_WROTE.includes(Reflect.get(floor, 'agentsMdMaxBytes'))) {
      return { changed: [], skipped: [] };
    }
    const raised = printJson(
      { ...floor, agentsMdMaxBytes: AGENTS_MD_BUDGET_32_1 },
      await appLineWidth(app),
    );
    // Owed only where the budget is what keeps the rows out.
    if ((await rowsGoIn(app, source)) || !(await rowsGoIn(app, raised))) {
      return { changed: [], skipped: [] };
    }
    await app.write(VERIFY_FLOOR_FILE, raised);
    return { changed: [VERIFY_FLOOR_FILE], skipped: [] };
  },
};
