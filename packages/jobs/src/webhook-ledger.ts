// The delivery ledger: what every outbound attempt is recorded in, and the one fact the mechanism
// reads back out of it — how many times in a row this endpoint has failed.
//
// A SEAM, exactly like `PurgeTarget`: an app with its own table implements it. The retention is
// seven years for one business and thirty days for the next, so no implementation here answers it
// (axiom 8) — `postgresWebhookLedger()` keeps every row until the app's own `prune(olderThanMs)`.
// What the framework owns is that every attempt IS recorded and the count disables an endpoint.

import { assert } from '@ultimat3/core';

/** One outbound attempt, as it happened. Bounded and JSON-safe, so a row can hold it verbatim. */
export interface WebhookAttempt {
  /** The `webhook()` declaration's name — the durable queue key deliveries are routed under. */
  readonly webhook: string;
  /**
   * The tenant the delivery ran under — the same one the job queue scopes its row by — absent for
   * `tenant: 'none'`. The mechanism always sets it. An endpoint is `(tenant, endpointId)`: two
   * orgs may number their endpoints alike, and one org's dead receiver must never disable another's.
   */
  readonly tenant?: string | undefined;
  readonly endpointId: string;
  readonly eventId: string;
  readonly topic: string;
  /** The JOB's attempt, 1-based: attempt 3 is the third time the queue handed this delivery out. */
  readonly attempt: number;
  readonly ok: boolean;
  /** The response status, or `null` when there was no response at all. */
  readonly status: number | null;
  /** When the attempt finished, in ms on the declaration's clock. */
  readonly at: number;
  readonly durationMs: number;
  /**
   * Why it failed, rendered by the framework and never by the receiver: the response BODY is not
   * here, because an endpoint that echoes the request has just written the payload into a second
   * table with a different retention. Absent on a success.
   */
  readonly error?: string;
}

/** Which tenant's endpoint a read or a verdict is about. `undefined`: `tenant: 'none'`. */
export interface WebhookTenantScope {
  readonly tenant?: string | undefined;
}

export interface WebhookDisableOptions extends WebhookTenantScope {
  /** Disable only while the endpoint's consecutive failure count is at least this. */
  readonly atLeast: number;
}

export interface WebhookLedger {
  /**
   * Append this attempt and answer how many CONSECUTIVE failures the endpoint now has — 0 when
   * `attempt.ok`. One method rather than an append plus a separate count, so the number the
   * mechanism disables on cannot be read from before the row it is deciding about.
   */
  record(attempt: WebhookAttempt): Promise<number>;
  /**
   * Stop delivering to this endpoint. Called by the attempt whose count reached `disableAfter` —
   * and, rarely, by a second attempt that was already in flight when the first one crossed it, so
   * an implementation is IDEMPOTENT: disabling a disabled endpoint changes nothing. Re-enabling is
   * the app's — a dead endpoint that heals itself is a retry loop with no end.
   *
   * The mechanism passes `atLeast` (its `disableAfter`): disable only while the endpoint's
   * consecutive count still meets it, decided in the same write. An app that re-enabled the
   * endpoint between that attempt's `record` and this call reset the count, and a stale verdict
   * must not undo the repair. A ledger that ignores it keeps that race.
   */
  disable(endpointId: string, reason: string, options?: WebhookDisableOptions): Promise<void>;
  /**
   * Whether `disable` has switched this endpoint off. Asked before every attempt opens a socket,
   * because `disable` is the only thing the mechanism writes: a ledger that recorded the verdict
   * and was never asked for it again is an endpoint that keeps receiving POSTs. An app whose
   * `disable` sets its endpoint row's `disabled` column answers from that same column.
   */
  isDisabled(endpointId: string, scope?: WebhookTenantScope): Promise<boolean>;
}

/** The one key an endpoint has in a ledger: its tenant (`''` for none, as the queue's) and id. */
export const webhookEndpointKey = (tenant: string | undefined, endpointId: string): string =>
  JSON.stringify([tenant ?? '', endpointId]);

/** Attempts one process keeps before the oldest go. A dev ledger that grows forever is a leak. */
export const DEFAULT_MAX_WEBHOOK_ATTEMPTS = 1_000;

export interface MemoryWebhookLedger extends WebhookLedger {
  /** Newest last, bounded by `maxAttempts`. */
  attempts(): readonly WebhookAttempt[];
  /**
   * Endpoint id -> the reason it was disabled, across every tenant, as shipped. Two tenants that
   * number an endpoint alike share one entry here: read `disabledIn` to tell them apart.
   */
  disabled(): ReadonlyMap<string, string>;
  /**
   * Endpoint id -> the reason it was disabled, within one tenant (`undefined`: `tenant: 'none'`).
   * Optional on the interface only so a ledger hand-written against 32.0 still compiles;
   * `memoryWebhookLedger()` always has it, so `?.` on one never short-circuits.
   */
  disabledIn?(tenant: string | undefined): ReadonlyMap<string, string>;
  reset(): void;
}

/**
 * The dev and test ledger, and honest about being one: a bounded ring in one heap, so nothing here
 * survives a restart and nothing here is shared between replicas. The consecutive count is derived
 * from a counter rather than by scanning the ring — a ring that evicted the failures would answer
 * a smaller number the longer an outage ran, which is the direction that never disables anything.
 */
export function memoryWebhookLedger(
  options: { readonly maxAttempts?: number } = {},
): MemoryWebhookLedger {
  const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_WEBHOOK_ATTEMPTS;
  assert(
    Number.isSafeInteger(maxAttempts) && maxAttempts >= 1,
    `memoryWebhookLedger maxAttempts is ${String(maxAttempts)}, which keeps no attempt at all`,
    `pass memoryWebhookLedger({ maxAttempts: ${DEFAULT_MAX_WEBHOOK_ATTEMPTS} }) or leave it out — a ledger that holds nothing cannot disable an endpoint`,
  );
  const attempts: WebhookAttempt[] = [];
  const consecutive = new Map<string, number>();
  /** Tenant (`''` for none) -> endpoint id -> reason. */
  const off = new Map<string, Map<string, string>>();
  const offIn = (tenant: string | undefined): Map<string, string> => {
    let one = off.get(tenant ?? '');
    if (one === undefined) {
      one = new Map();
      off.set(tenant ?? '', one);
    }
    return one;
  };

  return {
    record(attempt: WebhookAttempt): Promise<number> {
      attempts.push(attempt);
      if (attempts.length > maxAttempts) attempts.splice(0, attempts.length - maxAttempts);
      const key = webhookEndpointKey(attempt.tenant, attempt.endpointId);
      const failures = attempt.ok ? 0 : (consecutive.get(key) ?? 0) + 1;
      // Deleted at zero rather than written as one, the bound `limits.ts` keeps for the same
      // reason: a healthy endpoint must not cost a permanent map entry per org that creates one.
      if (failures === 0) consecutive.delete(key);
      else consecutive.set(key, failures);
      return Promise.resolve(failures);
    },
    disable(endpointId: string, reason: string, options?: WebhookDisableOptions): Promise<void> {
      const count = consecutive.get(webhookEndpointKey(options?.tenant, endpointId)) ?? 0;
      if (options !== undefined && count < options.atLeast) return Promise.resolve();
      // The FIRST reason stays: it names the run that switched the endpoint off, and a late
      // in-flight attempt repeating the verdict must not overwrite it.
      const verdicts = offIn(options?.tenant);
      if (!verdicts.has(endpointId)) verdicts.set(endpointId, reason);
      return Promise.resolve();
    },
    isDisabled: (endpointId: string, scope?: WebhookTenantScope): Promise<boolean> =>
      Promise.resolve(off.get(scope?.tenant ?? '')?.has(endpointId) === true),
    attempts: (): readonly WebhookAttempt[] => [...attempts],
    disabled: (): ReadonlyMap<string, string> =>
      new Map([...off.values()].flatMap((verdicts) => [...verdicts])),
    disabledIn: (tenant: string | undefined): ReadonlyMap<string, string> =>
      new Map(off.get(tenant ?? '')),
    reset(): void {
      attempts.length = 0;
      consecutive.clear();
      off.clear();
    },
  };
}
