// Repair the combined scaffold brief after the 32.1.0 budget could not fit both guard additions.
import { AGENTS_MD_MAX_BYTES } from '@ultimat3/manifest';
import { VERIFY_FLOOR_FILE } from '../verify-floor';
import { AGENTS_MD_BUDGET_31_53 } from './agents-md-budget';
import { AGENTS_MD_BUDGET_32_1 } from './agents-md-budget-promoted';
import type { Codemod } from './codemod';
import { codemod as promoted } from './docs-shipped-guards-promoted';

const BUDGET = 13_900;
const FRAMEWORK_BUDGETS: readonly unknown[] = [
  undefined,
  AGENTS_MD_MAX_BYTES,
  AGENTS_MD_BUDGET_31_53,
  13_400,
  AGENTS_MD_BUDGET_32_1,
];

export const codemod: Codemod = {
  id: 'agents-md-budget-merged',
  since: '32.1.1',
  summary: 'raise the scaffold brief budget and retry the promoted guard rows',
  async run(app) {
    const source = await app.read(VERIFY_FLOOR_FILE);
    const changed: string[] = [];
    if (source !== undefined) {
      let floor: unknown;
      try {
        floor = JSON.parse(source);
      } catch {
        return {
          changed,
          skipped: [
            {
              path: VERIFY_FLOOR_FILE,
              reason: `Fix invalid JSON, then set agentsMdMaxBytes to ${BUDGET} if it is framework-owned`,
            },
          ],
        };
      }
      if (
        typeof floor === 'object' &&
        floor !== null &&
        !Array.isArray(floor) &&
        FRAMEWORK_BUDGETS.includes(Reflect.get(floor, 'agentsMdMaxBytes'))
      ) {
        await app.write(
          VERIFY_FLOOR_FILE,
          `${JSON.stringify({ ...floor, agentsMdMaxBytes: BUDGET }, null, 2)}\n`,
        );
        changed.push(VERIFY_FLOOR_FILE);
      }
    }
    const result = await promoted.run(app);
    return { changed: [...changed, ...result.changed], skipped: result.skipped };
  },
};
