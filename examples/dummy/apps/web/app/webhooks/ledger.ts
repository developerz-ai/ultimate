/**
 * Postly's `WebhookLedger` — the delivery mechanism's record, over the app's own
 * `webhook_deliveries` table. `postgresWebhookLedger()` is the framework's durable one, keyed by
 * `(tenant, endpoint_id)` in its own `x_webhook_*` tables; Postly keeps its own because the rows are
 * app-owned — an entity under its tenancy and policies, the verdict on the endpoint row the app
 * already reads, and deleted with their endpoint. Every method runs inside the delivery's run,
 * under the endpoint's org.
 */

import { driver, WEBHOOK_ERROR_MAX } from '@postly/db';
import { isUltimateError } from '@ultimat3/core';
import type { WebhookAttempt, WebhookDisableOptions, WebhookLedger } from '@ultimat3/jobs';
import { countAttempt, disableEndpoint, endpointById, insertDelivery, lastDelivery } from './repo';

/**
 * How many times one attempt re-reads after losing `(endpointId, seq)` to a concurrent one. Each
 * loss means another attempt to this endpoint landed in between, so the bound is the endpoint's
 * concurrent deliveries — never a wait.
 */
const SEQ_TRIES = 8;

/** The number this attempt picked was taken: `webhook_delivery_seq_unique`, the database's 23505. */
const seqTaken = (error: unknown): boolean =>
  isUltimateError(error) && error.code === 'X_DB_UNIQUE_VIOLATION';

/** One attempt as a row, numbered `seq` and carrying the count it leaves the endpoint at. */
const rowOf = (
  attempt: WebhookAttempt,
  orgId: string,
  seq: number,
  consecutiveFailures: number,
) => ({
  orgId,
  endpointId: attempt.endpointId,
  seq,
  webhook: attempt.webhook,
  eventId: attempt.eventId,
  topic: attempt.topic,
  attempt: attempt.attempt,
  ok: attempt.ok,
  status: attempt.status,
  durationMs: Math.round(attempt.durationMs),
  // Rendered by the framework and bounded by the column: the tail of a long cause is noise.
  error: attempt.error === undefined ? null : attempt.error.slice(0, WEBHOOK_ERROR_MAX),
  consecutiveFailures,
  at: new Date(attempt.at),
});

export const postlyWebhookLedger: WebhookLedger = {
  /**
   * Count the attempt on the endpoint, append it as a row, and answer the endpoint's consecutive
   * failures. The count is the endpoint's own column, moved in the write (`increment(1)`, or `0` on
   * a success), so two deliveries finishing together both count and the disable below reads the
   * same row it writes. The delivery row records the count this attempt left.
   *
   * Both writes are ONE transaction: a row that fails to land takes its count back with it, or the
   * job's retry of the attempt would count it twice and disable the endpoint early. On Postgres the
   * count's row lock also orders concurrent attempts to one endpoint, numbering them in turn.
   *
   * Rows are numbered per endpoint: `(endpointId, seq)` is unique, so of two attempts reading row N
   * the database takes exactly one N+1 and the other re-reads. Each insert is its own savepoint, so
   * a lost number aborts only it — the memory driver holds no row lock, and races here.
   */
  record(attempt: WebhookAttempt): Promise<number> {
    return driver.transactor().run(async () => {
      const endpoint = await countAttempt(attempt.endpointId, attempt.ok);
      // The mechanism read this endpoint a moment ago; gone now means deleted mid-attempt, and its
      // rows cascade with it — there is nothing left to count toward.
      if (endpoint === null) return 0;
      const { orgId, consecutiveFailures } = endpoint;
      for (let tries = 1; ; tries += 1) {
        try {
          await driver.transactor().run(async () => {
            const previous = await lastDelivery(attempt.endpointId);
            const seq = (previous?.seq ?? 0) + 1;
            await insertDelivery(rowOf(attempt, orgId, seq, consecutiveFailures));
          });
          return consecutiveFailures;
        } catch (error) {
          if (!seqTaken(error) || tries >= SEQ_TRIES) throw error;
        }
      }
    });
  },

  /**
   * Only while the endpoint's count still meets `atLeast`: a delivery that succeeded since the
   * failing attempt read its count reset it, and the endpoint stays on. One statement — the count
   * is a filter on the row the disable writes — so no success can land between a read and it.
   */
  async disable(
    endpointId: string,
    reason: string,
    options?: WebhookDisableOptions,
  ): Promise<void> {
    await disableEndpoint(endpointId, reason, options?.atLeast);
  },

  /** Answered from the column `disable` sets — the one place the verdict lives. */
  async isDisabled(endpointId: string): Promise<boolean> {
    const endpoint = await endpointById(endpointId);
    return endpoint !== null && endpoint.disabledReason !== null;
  },
};
