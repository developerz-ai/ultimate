// 33.2.0: an island keeps what a visitor typed, picked or focused before it mounted, about 2.5 kB
// each, and the budgets `x new` wrote up to 33.1.4 left less room than that: an app nobody edited
// went red on `bun update`. `solid-2-budgets` (32.0.0) never runs on a hop from 33.1, so this does.

import { RESOURCE_PAGE_BUDGET_BLOCK } from '../templates/resource-page';
import { DASHBOARD_BUDGET_BLOCK } from '../templates/scaffold-dashboard-shared';
import { DASHBOARD_MOTION_BUDGET_BLOCK } from '../templates/shapes/dashboard-motion';
import { OFFLINE_BUDGET } from '../templates/shapes/offline';
import type { Codemod } from './codemod';
import { raiseShippedBudgets } from './shipped-budgets';

// Each block 32.0.0 to 33.1.4 wrote: one text per page in every tag between them.
const SHIPPED = new Map([
  ['d6aba94e2b5c6f4bf3cb3aabd58320f8818a9c0b38e151db68190713ac832000', DASHBOARD_BUDGET_BLOCK], // 60kb
  [
    '4d2c093f4c15e7c3a0413b24885f262be5590b0ef13d9a65a25ff64d7288e0aa', // 78kb
    DASHBOARD_MOTION_BUDGET_BLOCK,
  ],
  ['f5ad1b119c59b321f5efdd5bdfba3e6310dd3d4c96d8ff773ab2dac460a905cd', RESOURCE_PAGE_BUDGET_BLOCK], // 92kb
  ['ef2706397a74b9dff493a744db936a28f16bde79b5bfd2dea7046878c9500f0c', OFFLINE_BUDGET], // 182kb
]);

export const codemod: Codemod = {
  id: 'island-budgets',
  since: '33.2.0',
  summary:
    "the scaffold's own dashboard, resource and offline page budgets rise to the bytes 33.2.0 measures; one the app wrote or raised is left alone",
  run: raiseShippedBudgets(SHIPPED),
};
