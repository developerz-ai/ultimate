// 33.3.0: the page boot keeps a write queued offline until it is known to be saved or refused, 8.8 kB
// that the budget 33.2.0 wrote on the offline shape's /posts has no room for. `island-budgets`
// (33.2.0) never runs on a hop from 33.2, so this does.

import { OFFLINE_BUDGET } from '../templates/shapes/offline';
import type { Codemod } from './codemod';
import { raiseShippedBudgets } from './shipped-budgets';

const SHIPPED = new Map([
  ['8a50a4c29bf3e2b100f905dbd1af4ed8404c8f71185b57948bb5cbc9e24d4e59', OFFLINE_BUDGET], // 188kb
]);

export const codemod: Codemod = {
  id: 'offline-budget',
  since: '33.3.0',
  summary:
    "the offline shape's own /posts budget rises to the bytes 33.3.0 measures; one the app wrote or raised is left alone",
  run: raiseShippedBudgets(SHIPPED),
};
