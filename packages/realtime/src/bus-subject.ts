// Single responsibility: the one subject builder for a SHARED bus — which app a subject belongs
// to. Every subject the framework puts on NATS goes through `NatsTransport`, which scopes it here;
// presence keys are scoped by the same namespace (`nats-kv.ts`).
//
// The change feed, its handover and resync markers, channel events, device claims and cache
// invalidations all cross the bus. Until 2026-12 `x.change.<table>.<orgId>` named no app, every sync node subscribed
// to `x.change.>`, and two apps on one NATS account received each other's rows.

/** The reserved root: no unscoped framework subject starts with it, so no legacy wildcard hears it. */
export const APP_SUBJECT_ROOT = 'x.app';

/**
 * The header a LEGACY (unscoped) copy carries during the compatibility window: the publisher's
 * namespace. A scoped subscriber drops every legacy message that has it — the scoped copy of that
 * message already reached whoever it was for — and keeps only one from a node that predates the
 * namespace, which cannot say whose it is.
 */
export const BUS_APP_HEADER = 'X-Ultimate-App';

/**
 * An app name as ONE subject token and one KV key token: anything outside `[A-Za-z0-9_-]` becomes
 * `_`. A `.` would split the token, `*`/`>` are wildcards, whitespace ends the subject.
 */
export function busNamespace(app: string): string {
  return app.replaceAll(/[^A-Za-z0-9_-]/g, '_') || '_';
}

/** `x.app.<namespace>.<subject>` — the subject as the wire carries it. */
export function scopedSubject(namespace: string, subject: string): string {
  return `${APP_SUBJECT_ROOT}.${namespace}.${subject}`;
}

/** The subject the caller wrote, from the one the wire carried; a legacy subject passes as is. */
export function unscopedSubject(namespace: string, subject: string): string {
  const prefix = `${APP_SUBJECT_ROOT}.${namespace}.`;
  return subject.startsWith(prefix) ? subject.slice(prefix.length) : subject;
}
