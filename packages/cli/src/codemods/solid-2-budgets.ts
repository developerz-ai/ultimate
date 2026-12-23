// major 32: Solid 2's runtime is larger than 1.9's, and every island carries it: the scaffold's
// resource page and the offline shape's /posts measure past the budgets `x new` wrote. A page that
// still carries the scaffold's own budget block, its measurement unedited, takes today's block and
// its test today's figure; a budget the author wrote, or raised past it, is the author's.

import { RESOURCE_PAGE_BUDGET_BLOCK } from '../templates/resource-page';
import { OFFLINE_BUDGET } from '../templates/shapes/offline';
import type { Codemod } from './codemod';
import { raiseShippedBudgets } from './shipped-budgets';

// Full rendered blocks from the first 31.x tags with each measurement, including each raise.
const SHIPPED = new Map([
  ['047565f08c6b9f176608f1f30e6cbd965195fbf5b6ba9d13fd8a44e992b07319', RESOURCE_PAGE_BUDGET_BLOCK], // v31.0.0
  ['c76a4fd927dc2a62938fd30f3a99723b9e9e0b7635f40d045c04a6e870fb6f17', OFFLINE_BUDGET], // v31.38.0
  ['dce1e46f7b866411d9afb898a705f4fb183c9c48c9a4e8b1c5c563390efc5686', OFFLINE_BUDGET], // v31.44.0
  ['82652f6304cd8133dc1988b6da90df1e6358c9c87711b6af47d614c7985ecac5', OFFLINE_BUDGET], // v31.52.0
]);

export const codemod: Codemod = {
  id: 'solid-2-budgets',
  since: '32.0.0',
  summary:
    "the scaffold's resource page and offline /posts budgets rise to the bytes Solid 2 measures",
  run: raiseShippedBudgets(SHIPPED),
};
