// `postgresWebhookLedger({ executor })`: the durable `WebhookLedger`, its attempts and disable
// verdicts shared by every replica and kept across restarts. Retention and re-enabling are the app's
// (axiom 8): it schedules `prune(olderThanMs)` and calls `enable(endpointId, { tenant })`, `tenant:
// undefined` for an endpoint delivered under `tenant: 'none'`.

import type { PgExecutor } from '@ultimat3/core';
import { assert } from '@ultimat3/core';
import {
  SQL_WEBHOOK_DISABLE,
  SQL_WEBHOOK_DISABLE_AT_LEAST,
  SQL_WEBHOOK_ENABLE,
  SQL_WEBHOOK_IS_DISABLED,
  SQL_WEBHOOK_PRUNE,
  SQL_WEBHOOK_PRUNE_CUTOFF,
  SQL_WEBHOOK_RECORD,
} from './driver-pg-webhook-sql';
import type {
  WebhookAttempt,
  WebhookDisableOptions,
  WebhookLedger,
  WebhookTenantScope,
} from './webhook-ledger';

/** Rows one prune statement deletes before the next: short statements, never one long lock. */
export const WEBHOOK_PRUNE_BATCH = 5_000;

export interface PostgresWebhookLedgerOptions {
  /** The pool the tables live on — `dbExecutor(() => client)` from `@ultimat3/db`. */
  readonly executor: PgExecutor;
}

export interface PostgresWebhookLedger extends WebhookLedger {
  /**
   * Clear the verdict and the count of an endpoint the app has repaired. The tenant is REQUIRED:
   * the endpoint is `(tenant, endpointId)`, and a defaulted one would enable nothing, silently.
   */
  enable(endpointId: string, scope: Required<WebhookTenantScope>): Promise<void>;
  /** Delete attempts recorded more than `olderThanMs` ago, by the database clock. Answers the count. */
  prune(olderThanMs: number): Promise<number>;
}

export function postgresWebhookLedger(
  options: PostgresWebhookLedgerOptions,
): PostgresWebhookLedger {
  const exec = options.executor;
  return {
    async record(attempt: WebhookAttempt): Promise<number> {
      const rows = await exec.query<{ consecutive_failures: number | string }>(SQL_WEBHOOK_RECORD, [
        attempt.webhook,
        attempt.endpointId,
        attempt.eventId,
        attempt.topic,
        attempt.attempt,
        attempt.ok,
        attempt.status,
        attempt.at,
        attempt.durationMs,
        attempt.error ?? null,
        attempt.tenant ?? '',
      ]);
      return Number(rows[0]?.consecutive_failures ?? 0);
    },
    async disable(
      endpointId: string,
      reason: string,
      options?: WebhookDisableOptions,
    ): Promise<void> {
      const tenant = options?.tenant ?? '';
      if (options === undefined)
        await exec.query(SQL_WEBHOOK_DISABLE, [endpointId, reason, tenant]);
      else {
        await exec.query(SQL_WEBHOOK_DISABLE_AT_LEAST, [
          endpointId,
          reason,
          options.atLeast,
          tenant,
        ]);
      }
    },
    async isDisabled(endpointId: string, scope?: WebhookTenantScope): Promise<boolean> {
      const rows = await exec.query<{ disabled: boolean }>(SQL_WEBHOOK_IS_DISABLED, [
        endpointId,
        scope?.tenant ?? '',
      ]);
      return rows[0]?.disabled === true;
    },
    async enable(endpointId: string, scope: Required<WebhookTenantScope>): Promise<void> {
      await exec.query(SQL_WEBHOOK_ENABLE, [endpointId, scope.tenant ?? '']);
    },
    async prune(olderThanMs: number): Promise<number> {
      assert(
        Number.isSafeInteger(olderThanMs) && olderThanMs >= 0,
        `postgresWebhookLedger prune(${String(olderThanMs)}) is not a whole number of milliseconds, zero or more`,
        'ledger.prune(30 * 86_400_000) — from a task() at the retention window your app keeps',
      );
      const [at] = await exec.query<{ cutoff: string }>(SQL_WEBHOOK_PRUNE_CUTOFF, [olderThanMs]);
      const cutoff = at?.cutoff;
      if (cutoff === undefined) return 0;
      let pruned = 0;
      for (;;) {
        const rows = await exec.query(SQL_WEBHOOK_PRUNE, [cutoff, WEBHOOK_PRUNE_BATCH]);
        pruned += rows.length;
        if (rows.length < WEBHOOK_PRUNE_BATCH) return pruned;
      }
    },
  };
}
