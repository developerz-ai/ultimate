// The cancel's rows of the plan table (`statement-plans-cases-fixture.ts`): four statements per
// surface, because a run that owes an undo is held, then ended or turned round (`cancel-pg.ts`), the
// enqueue that finds one of its key still undoing itself, and what an older worker left behind one.
// And the retry that brings a cancelled run back, a batch's send, and its question about its jobs.

import { SQL_ENQUEUE_MANY_RECORDED } from './driver-pg-enqueue-many';
import {
  SQL_ENQUEUE_AFTER_CANCEL,
  SQL_ENQUEUE_AFTER_CANCEL_HELD,
  SQL_ENQUEUE_HELD,
} from './driver-pg-enqueue-sql';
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

/** The claim of a batch's sender: the running row's. */
const SENDER = [SEEDED.running, SEEDED.worker, 1];

/** `SQL_ENQUEUE`'s twelve, the sixth the run id, over a key nobody holds. */
const SENT_AGAIN = AFTER_CANCEL.with(4, 'batch:again').with(5, crypto.randomUUID());

/** A batch of 200, its sender the running row: the requests, then the step put with them and its claim. */
const batchSend = (of: (at: number) => { readonly [column: string]: unknown }) => [
  JSON.stringify(
    Array.from({ length: 200 }, (_, at) => ({
      ...{ id: crypto.randomUUID(), runId: crypto.randomUUID(), name: 'mail.send', queue: 'mail' },
      ...{ input: { at }, maxAttempts: 3, runAt: 0, tenantId: 'org-3', ...of(at) },
    })),
  ),
  ...[SEEDED.runningRun, 'fetch', '{}', ...SENDER],
];

/** The seed's ready rows 1 to 200, by the name and the tenant it gives each. */
const HELD_KEYS = batchSend((at) => ({
  idempotencyKey: `ready:${at + 1}`,
  name: ['mail.send', 'report.build', 'invoice.sync', 'webhook.deliver'][(at + 1) % 4],
  tenantId: (at + 1) % 7 === 0 ? undefined : `org-${(at + 1) % 20}`,
}));

export const cancelPlans: Readonly<Record<string, PlannedStatement>> = {
  SQL_JOB_REQUEUE: {
    sql: SQL_JOB_REQUEUE,
    cases: [
      { label: 'from a step', params: [SEEDED.dead, 'charge', 0] },
      { label: 'a cancelled run of 1,500 steps, undone', params: [SEEDED.undone, null, 0] },
      { label: 'that run from a step', params: [SEEDED.undone, 'page:1450', 0] },
    ],
  },
  SQL_ENQUEUE_MANY_RECORDED: {
    sql: SQL_ENQUEUE_MANY_RECORDED,
    cases: [
      ...one(batchSend((at) => ({ idempotencyKey: `batch:${at}` }))),
      { label: 'over keys that live jobs hold', params: HELD_KEYS },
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
  SQL_ENQUEUE_AFTER_CANCEL_HELD: {
    sql: SQL_ENQUEUE_AFTER_CANCEL_HELD,
    cases: one([...AFTER_CANCEL, ...SENDER]),
  },
  SQL_ENQUEUE_HELD: { sql: SQL_ENQUEUE_HELD, cases: one([...SENT_AGAIN, ...SENDER]) },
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
