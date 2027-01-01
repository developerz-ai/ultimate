// Single responsibility: what stands between the admin and the log it was handed. A draft leaves
// here with who acted and none of the app's facts about them, and a run with nobody watching it is
// told the moment an entry could not be written.

import type { AuditLog } from './audit';
import type { AdminActor } from './authz';

/** Every declared field of an operator but their facts: a new one is a type error until it is here. */
type Logged = {
  readonly [Field in Exclude<keyof AdminActor, 'facts'>]-?: AdminActor[Field] | undefined;
};

/**
 * Who acted, field by field, and never a copy of the object: an app's operator holds what the app put
 * there, its facts under a name of its own among it, and a log of JSON writes all it is given.
 */
const whoActed = (actor: AdminActor): AdminActor => {
  const { roles, scopes, permissions, onBehalfOf: origin } = actor;
  const logged: Logged = {
    id: actor.id,
    kind: actor.kind,
    orgId: actor.orgId,
    roles: roles && [...roles],
    scopes: scopes && [...scopes],
    permissions: permissions && [...permissions],
    onBehalfOf: origin && { actorId: origin.actorId, actorKind: origin.actorKind },
    locale: actor.locale,
    timeZone: actor.timeZone,
  };
  const held = Object.entries(logged).filter(([, value]) => value !== undefined);
  return { ...Object.fromEntries(held), id: actor.id };
};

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
  append: (draft, stored) => log.append({ ...draft, actor: whoActed(draft.actor) }, stored),
});

export interface WatchedAudit {
  readonly log: AuditLog;
  /**
   * The first entry the log refused, once there is one. Never the end of a call that saves as it
   * goes: what it did stays done, and its row must not run again for want of a line. Its next row
   * does not begin where its start cannot be written, which stops a run with no record as well.
   */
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
      append: async (draft, stored) => {
        try {
          return await log.append(draft, stored);
        } catch (error) {
          if (draft.startId === undefined) lost ??= { error };
          throw error;
        }
      },
    },
  };
};
