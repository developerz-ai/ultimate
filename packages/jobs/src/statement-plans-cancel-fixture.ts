// The cancel's rows of the plan table (`statement-plans-cases-fixture.ts`): four statements per
// surface, because a run that owes an undo is held, then ended or turned round (`cancel-pg.ts`), and
// the enqueue that finds one of its key still undoing itself.

import { SQL_ENQUEUE_AFTER_CANCEL } from './driver-pg-enqueue-sql';
import { SQL_CANCEL_AGAIN, SQL_CANCEL_HOLD, SQL_CANCEL_UNDO } from './driver-pg-sql';
import {
  SQL_JOB_CANCEL_AGAIN_FOR,
  SQL_JOB_CANCEL_FOR,
  SQL_JOB_CANCEL_HOLD_FOR,
  SQL_JOB_CANCEL_UNDO_FOR,
} from './job-status-pg';
import type { PlanCase, PlannedStatement } from './statement-plans-cases-fixture';
import { SEEDED } from './statement-plans-seed-fixture';

const one = (params: readonly unknown[]): readonly PlanCase[] => [{ label: 'the call', params }];

/** A tenant's own job: the id under its tenant, and any name or one. */
const FENCE = [SEEDED.running, 'org-3', 'mail.send'];

/** `SQL_ENQUEUE_REPLACE`'s twelve, over the key a live row holds, then whether it replaces. */
const AFTER_CANCEL = [
  crypto.randomUUID(),
  'mail.send',
  'mail',
  '{"to":"a"}',
  'named:running',
  crypto.randomUUID(),
  3,
  0,
  'org-3',
  null,
  null,
  null,
  true,
];

export const cancelPlans: Readonly<Record<string, PlannedStatement>> = {
  SQL_CANCEL_HOLD: { sql: SQL_CANCEL_HOLD, cases: one([SEEDED.running]) },
  SQL_CANCEL_UNDO: { sql: SQL_CANCEL_UNDO, cases: one([SEEDED.delayed, 'stopped', false]) },
  SQL_CANCEL_AGAIN: { sql: SQL_CANCEL_AGAIN, cases: one([SEEDED.running]) },
  SQL_ENQUEUE_AFTER_CANCEL: { sql: SQL_ENQUEUE_AFTER_CANCEL, cases: one(AFTER_CANCEL) },
  SQL_JOB_CANCEL_AGAIN_FOR: { sql: SQL_JOB_CANCEL_AGAIN_FOR, cases: one(FENCE) },
  SQL_JOB_CANCEL_FOR: { sql: SQL_JOB_CANCEL_FOR, cases: one([...FENCE, 'stopped by ada']) },
  SQL_JOB_CANCEL_HOLD_FOR: { sql: SQL_JOB_CANCEL_HOLD_FOR, cases: one(FENCE) },
  SQL_JOB_CANCEL_UNDO_FOR: {
    sql: SQL_JOB_CANCEL_UNDO_FOR,
    cases: one([...FENCE, 'stopped by ada', false]),
  },
};
