// The cancel's rows of the plan table (`statement-plans-cases-fixture.ts`): four statements per
// surface, because a run that owes an undo is held, then ended or turned round (`cancel-pg.ts`), the
// enqueue that finds one of its key still undoing itself, and what an older worker left behind one.
// And the retry that brings a cancelled run back, and a batch's question about its jobs.

import { SQL_ENQUEUE_AFTER_CANCEL } from './driver-pg-enqueue-sql';
import { SQL_JOB_REQUEUE } from './driver-pg-jobs-sql';
import { SQL_CANCEL_AGAIN, SQL_CANCEL_HOLD, SQL_CANCEL_UNDO } from './driver-pg-sql';
import { SQL_START_STRANDED, SQL_STRANDED_CANCELLED } from './driver-pg-stranded';
import { SQL_JOBS_BEHIND } from './job-behind';
import {
  SQL_JOB_CANCEL_AGAIN_FOR,
  SQL_JOB_CANCEL_FOR,
  SQL_JOB_CANCEL_HOLD_FOR,
  SQL_JOB_CANCEL_UNDO_FOR,
} from './job-status-pg';
import { SQL_JOB_TALLY } from './job-tally-pg';
import type { PlanCase, PlannedStatement } from './statement-plans-cases-fixture';
import { SEEDED } from './statement-plans-seed-fixture';

const one = (params: readonly unknown[]): readonly PlanCase[] => [{ label: 'the call', params }];

/** A tenant's own job: the id under its tenant, and any name or one. */
const FENCE = [SEEDED.running, 'org-3', 'mail.send'];

/** `SQL_ENQUEUE_REPLACE`'s twelve, over the key a live row holds, the sixth whether it replaces. */
const AFTER_CANCEL = [
  crypto.randomUUID(),
  'mail.send',
  'mail',
  '{"to":"a"}',
  'named:running',
  true,
  3,
  0,
  'org-3',
  null,
  null,
  null,
];

export const cancelPlans: Readonly<Record<string, PlannedStatement>> = {
  SQL_JOB_REQUEUE: {
    sql: SQL_JOB_REQUEUE,
    cases: [
      { label: 'from a step', params: [SEEDED.dead, 'charge', 0] },
      { label: 'a cancelled run of 1,500 steps, undone', params: [SEEDED.undone, null, 0] },
      { label: 'that run from a step', params: [SEEDED.undone, 'page:1450', 0] },
    ],
  },
  SQL_JOB_TALLY: {
    sql: SQL_JOB_TALLY,
    cases: one([[SEEDED.running, SEEDED.dead, crypto.randomUUID()]]),
  },
  SQL_JOBS_BEHIND: { sql: SQL_JOBS_BEHIND, cases: one(['mail.send', [crypto.randomUUID()]]) },
  SQL_CANCEL_HOLD: { sql: SQL_CANCEL_HOLD, cases: one([SEEDED.running]) },
  SQL_CANCEL_UNDO: { sql: SQL_CANCEL_UNDO, cases: one([SEEDED.delayed, 'stopped']) },
  SQL_CANCEL_AGAIN: { sql: SQL_CANCEL_AGAIN, cases: one([SEEDED.running]) },
  SQL_ENQUEUE_AFTER_CANCEL: { sql: SQL_ENQUEUE_AFTER_CANCEL, cases: one(AFTER_CANCEL) },
  SQL_START_STRANDED: { sql: SQL_START_STRANDED, cases: one([['mail.send'], 50]) },
  SQL_STRANDED_CANCELLED: { sql: SQL_STRANDED_CANCELLED, cases: one([['mail.send'], 1_000]) },
  SQL_JOB_CANCEL_AGAIN_FOR: { sql: SQL_JOB_CANCEL_AGAIN_FOR, cases: one(FENCE) },
  SQL_JOB_CANCEL_FOR: { sql: SQL_JOB_CANCEL_FOR, cases: one([...FENCE, 'stopped by ada']) },
  SQL_JOB_CANCEL_HOLD_FOR: { sql: SQL_JOB_CANCEL_HOLD_FOR, cases: one(FENCE) },
  SQL_JOB_CANCEL_UNDO_FOR: {
    sql: SQL_JOB_CANCEL_UNDO_FOR,
    cases: one([...FENCE, 'stopped by ada']),
  },
};
