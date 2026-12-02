// second person signing in on the same browser gets a NEW endpoint instead: `subscribeToPush`
// replaces the browser's subscription on that refusal, and the old row meets its 404/410.

import { PwaPushSubscriptionConflictError, PwaPushSubscriptionInvalidError } from './errors';
import type { PushSubscriptionRecord } from './push';

/**
 * Delete one endpoint. With `actorId`, only when it is that actor's — an unsubscribe names its
 * owner, so an endpoint somebody else holds is simply absent. Without, unconditionally.
 */
export interface PushSubscriptionStore {
  save(record: PushSubscriptionRecord): Promise<void>;
  /** Every subscription of one actor, ordered by endpoint (code point) — one order in both stores. */
  listFor(actorId: string): Promise<readonly PushSubscriptionRecord[]>;
  /** The row held for one endpoint, if any — read current keys before a sender deletes it. */
  get(endpoint: string): Promise<PushSubscriptionRecord | undefined>;
  /**
   * Delete one endpoint. With `actorId`, only when it is that actor's — an unsubscribe names its
   * owner, so an endpoint somebody else holds is simply absent. Without, unconditionally.
   */
  remove(endpoint: string, actorId?: string): Promise<boolean>;
}

function record(endpoint: string, actorId: string, keys?: { p256dh: string; auth: string; locale?: string; time_zone?: string; expiration_time?: Date | null }): PushSubscriptionRecord {
  const baseRecord: PushSubscriptionRecord = {
    endpoint,
    actorId,
    keys: keys ?? { p256dh: `p-${endpoint}`, auth: `a-${endpoint}` },
    locale: keys?.locale ?? 'en',
    time_zone: keys?.time_zone ?? 'Europe/Berlin',
    expiration_time: keys?.expiration_time ?? null,
    createdAt: new Date(),
  };
  return baseRecord;
}

// Memory store implementation
export function memoryPushSubscriptionStore(): PushSubscriptionStore {
  const rows = new Map<string, PushSubscriptionRecord>();

  return {
    async save(record) {
      const existing = rows.get(record.endpoint);
      if (existing !== undefined && existing.actorId !== record.actorId) {
        return Promise.reject(new PwaPushSubscriptionConflictError({
          endpoint: record.endpoint,
          actorId: record.actorId,
        }));
      }
      // One browser, one subscription: an endpoint another actor holds is not handed over,
      // so delivery still reaches whoever created it and its keys stay theirs.
      // The owner may refresh its own keys; a different actor replaces the subscription.
      rows.set(
        record.endpoint,
        existing === undefined ? record : { ...record, createdAt: existing.createdAt },
      );
      return Promise.resolve();
    },

    async listFor(actorId: string) {
      return [...rows.values()].filter((row) => row.actorId === actorId).sort((a, b) => a.endpoint.localeCompare(b.endpoint));
    },

    async get(endpoint: string) {
      return Promise.resolve(rows.get(endpoint));
    },

    async remove(endpoint: string, actorId?: string) {
      const row = rows.get(endpoint);
      if (row === undefined || (actorId !== undefined && row.actorId !== actorId)) {
        return false;
      }
      rows.delete(endpoint);
      return true;
    },
  };
}
