// Single responsibility: what stands between the admin and the log it was handed. A draft leaves
// here with who acted and none of the app's facts about them, and a run with nobody watching it is
// told the moment an entry could not be written.

import type { AuditLog } from './audit';
import type { AdminActor } from './authz';

/**
 * `log` as every surface of one admin writes to it. A log may store `draft.actor` whole, in a table
 * nothing is deleted from; the operator's facts are the app's own, of any shape, and belong to the
 * request that resolved them (on a worker, reading one is refused). So they never reach it.
 */
export const withoutFacts = (log: AuditLog): AuditLog => ({
  get kind() {
    return log.kind;
  },
  entries: (query) => log.entries(query),
  atomic: (run) => log.atomic(run),
  append: (draft) => {
    const { facts: _facts, ...actor }: AdminActor = draft.actor;
    return log.append({ ...draft, actor });
  },
});

export interface WatchedAudit {
  readonly log: AuditLog;
  /** The first entry the log refused, once there is one. */
  lost(): { readonly error: unknown } | undefined;
}

/**
 * `log`, remembering the first entry it could not write. A batch answers a row whose handler threw
 * with `failed` and goes on, which is right for the row and not for the record: a queued chunk asks
 * this after each row, so it does not act on the next one with nothing to write it down in.
 */
export const watched = (log: AuditLog): WatchedAudit => {
  let lost: { readonly error: unknown } | undefined;
  return {
    lost: () => lost,
    log: {
      kind: log.kind,
      entries: (query) => log.entries(query),
      atomic: (run) => log.atomic(run),
      append: async (draft) => {
        try {
          return await log.append(draft);
        } catch (error) {
          lost ??= { error };
          throw error;
        }
      },
    },
  };
};
