// Append-only audit log: actor, operation, entity, before/after diff, requestId, timestamp.
// If it isn't logged, it didn't happen — so denied and failed attempts are logged too, and
// there is deliberately no update or delete on this interface.

import { canonicalJson, finiteCount, REDACTED } from '@ultimat3/core';
import type { AuditSink } from '@ultimat3/core/adapter';
import type { AdminActor, AdminDecision } from './authz';
import { AdminFilterInvalidError } from './errors';
import { instantOf } from './list-filters';
import type { AdminRow } from './registry';

/** Named once, so both refusals below say the same thing about the same call. */
const SUBJECT = 'memoryAuditLog';

export interface AuditFieldDiff {
  readonly field: string;
  readonly before: unknown;
  readonly after: unknown;
}

export type AuditOutcome = 'allowed' | 'denied' | 'failed';

const OUTCOMES: Readonly<Record<AuditOutcome, true>> = {
  allowed: true,
  denied: true,
  failed: true,
};
/** Every outcome there is: the one list a store decodes by and the trail's filter offers. */
export const AUDIT_OUTCOMES = Object.keys(OUTCOMES) as readonly AuditOutcome[];

export interface AuditEntry {
  readonly id: string;
  /** ISO-8601 UTC. Stored UTC, formatted per viewer zone at the edge. */
  readonly at: string;
  readonly requestId: string;
  readonly actor: {
    readonly id: string;
    readonly roles: readonly string[];
    /** The tenant the actor acted under. Absent for a single-tenant app. */
    readonly orgId?: string;
  };
  /** `list` | `create` | `update` | `delete`, or an action name. */
  readonly operation: string;
  readonly kind: 'operation' | 'action';
  readonly entity: string;
  readonly entityId: string | null;
  readonly permission: string;
  readonly outcome: AuditOutcome;
  /** i18n key or policy rule name explaining the outcome. */
  readonly reason: string;
  readonly diff: readonly AuditFieldDiff[];
  /**
   * The start of a call, and not its end: written before the handler of an action that saves as it
   * goes (`AdminAction.savesAsItGoes`). Its outcome is `allowed`, for it was let through. How it came
   * out is the entry whose `startId` names this one.
   */
  readonly started?: true;
  /** The `started` entry of the call this one is the end of. */
  readonly startId?: string;
  /**
   * On a `started` entry that no entry ends: the call is still running, or it stopped before its
   * end was written. Found by the log when it is read, so an entry `append` answers never has it.
   */
  readonly unfinished?: true;
}

export interface AuditDraft {
  /**
   * The call's own, the same on every entry it leaves. An action that writes an entry for each thing
   * it changed passes `ctx.requestId`, and the trail shows them together.
   */
  readonly requestId: string;
  /**
   * Who acted. In the drafts a `defineAdmin({ audit })` log is handed, the declared fields and never
   * their `facts`, so it may store this whole (`audit-seam.ts`). A draft you build yourself, with
   * `deniedDraft()` too, holds the actor you gave it.
   */
  readonly actor: AdminActor;
  readonly operation: string;
  readonly kind: 'operation' | 'action';
  readonly entity: string;
  readonly entityId?: string | null;
  readonly permission: string;
  readonly outcome: AuditOutcome;
  readonly reason: string;
  readonly diff?: readonly AuditFieldDiff[];
  /** `AuditEntry.started`. The admin's to set, as `startId` is: an entry of an app's own starts no call. */
  readonly started?: true;
  /** `AuditEntry.startId`. The admin's to set: an entry of an app's own ends no call. */
  readonly startId?: string;
}

/** A position in the trail: the entry a page ended on. Entries are ordered `at` then `id`. */
export interface AuditCursor {
  readonly at: string;
  readonly id: string;
}

export interface AuditQuery {
  readonly entity?: string;
  /** One row's trail — what the detail page's history card asks, with `entity`. */
  readonly entityId?: string;
  readonly actorId?: string;
  /** Only entries written by an actor of this tenant. */
  readonly orgId?: string;
  readonly limit?: number;
  /** Keyset: only entries strictly OLDER than this one. There is no offset. */
  readonly before?: AuditCursor;
  /**
   * Leave out the reads that were allowed — `list`, `detail`, `search`, a page — and keep what
   * changed something or was refused. What a row's history shows.
   */
  readonly changes?: boolean;
  /** Only entries with this outcome: what was refused is `denied`, what threw is `failed`. */
  readonly outcome?: AuditOutcome;
  /** Only the entries of one request: a call's start, what it changed, and its end. */
  readonly requestId?: string;
  /** Only the starts with no end (`AuditEntry.unfinished`). */
  readonly unfinished?: boolean;
  /**
   * Only entries at or after this instant: ISO-8601 with an offset, or a bare `YYYY-MM-DD` as that
   * day's first instant in UTC. Anything else is `X_ADMIN_FILTER_INVALID` — no store invents a zone.
   */
  readonly since?: string;
  /** Only entries strictly BEFORE this instant — exclusive, so two windows never share an entry. */
  readonly until?: string;
}

export interface AuditLog {
  /**
   * Write one entry. A log that stores in the database joins the transaction open on ITS client: the
   * entry is there when that commits, and gone when it rolls back; outside one it is committed when
   * this resolves. So with `postgresAuditLog()` one entry for each thing a handler changed, appended
   * in the transaction of that change, is there exactly if the change is. A log with no such store
   * joins nothing: `memoryAuditLog()` holds the entry at once, whatever becomes of the transaction.
   *
   * `postgresAuditLog()` answers the entry of an allowed read and does not store it, unless `reads`.
   *
   * `stored` is called once with the entry when it is in the log, before any copy of it is handed on:
   * a throw after that is of a copy. A log that never calls it is taken at its throw, as not stored.
   */
  append(draft: AuditDraft, stored?: (entry: AuditEntry) => void): Promise<AuditEntry>;
  /**
   * Newest first, at most `limit` (`AUDIT_PAGE_MAX` at the outside). A copy — the log cannot be
   * mutated through what it hands out. Async because the record is a table, not this process.
   * A log of an app's own must honour EVERY field of `AuditQuery`: `/admin/audit` re-checks each
   * returned entry against the query (`auditEntryMatches`) and drops what does not match, so a log
   * that ignores `outcome` or a bound draws a short page — never an unfiltered one. `before` and
   * `limit` are the log's alone to apply: an entry cannot tell which page it is on.
   */
  entries(query?: AuditQuery): Promise<readonly AuditEntry[]>;
  /**
   * Run a write and its entry as ONE unit where the store can. The promise is this much: what `run`
   * writes, as the actor it was called for, commits together with the entry it appends, and a throw
   * undoes both. A durable log opens a transaction for it; the memory log has nothing to join and
   * runs `run` as it is.
   *
   * It carries no other actor. With row security on, a transaction knows one tenant, the one it was
   * opened for: as another tenant, `run` has its inserts refused and its updates match no row, in a
   * transaction of their own too (`X_DB_TENANT_CHANGED`). Nor does it keep anything of a call that
   * throws, such as the request for an approval it refuses with. An action that needs either
   * declares `savesAsItGoes`.
   */
  atomic<T>(run: () => Promise<T>): Promise<T>;
  /** `memory`, `postgres`, or an app's own word. What the manifest records about this admin. */
  readonly kind: string;
}

export interface AuditLogOptions {
  /**
   * Where a copy of every entry goes besides the log's own store: stdout as JSON lines, OTel.
   * `@ultimat3/core`'s one `AuditSink`, over this package's entry — there is no second interface.
   */
  readonly sinks?: readonly AuditSink<AuditEntry>[];
  /** Injected so tests get deterministic timestamps and ids. */
  readonly now?: () => Date;
  readonly nextId?: () => string;
  /** Ring size. The memory log is a dev/inspection buffer, not the system of record. */
  readonly capacity?: number;
}

/** The most entries one read answers, whatever it asked for. */
export const AUDIT_PAGE_MAX = 200;

/** What a read answers when it names no limit. */
export const AUDIT_PAGE_DEFAULT = 100;

/** The operations that only LOOK. An allowed one is a read; a refused one is still an event. */
export const AUDIT_READ_OPERATIONS: readonly string[] = ['list', 'detail', 'search', 'page'];

/** An entry that changed nothing and was refused nothing — the only kind `changes` leaves out. */
export const isAllowedRead = (entry: AuditEntry): boolean =>
  entry.kind === 'operation' &&
  entry.outcome === 'allowed' &&
  AUDIT_READ_OPERATIONS.includes(entry.operation);

/** The page size a query asks for, bounded. Refused when it is not a count at all. */
export const auditLimit = (subject: string, query: AuditQuery): number =>
  Math.min(
    AUDIT_PAGE_MAX,
    query.limit === undefined
      ? AUDIT_PAGE_DEFAULT
      : // `slice(0, NaN)` is `[]`: an unreadable limit would answer "nothing was ever logged".
        // 0 stays legal — asking for none is a coherent request.
        finiteCount(subject, 'entries limit', query.limit),
  );

/** The store refusal's fix: the two spellings a bound in `AuditQuery` may take. */
export const AUDIT_BOUND_FIX =
  "entries({ since: '2026-11-01', until: '2026-11-02T00:00:00+02:00' })   # a bound is YYYY-MM-DD (UTC) or ISO-8601 with an offset";

/** One bound, as the ISO instant a store compares — or refused, naming the grammar it takes. */
const boundOf = (subject: string, name: 'since' | 'until', raw: string): string => {
  const at = instantOf(raw);
  if (at !== undefined) return at;
  throw new AdminFilterInvalidError({
    entity: subject,
    asked: `${name}=${raw}`,
    cause: 'is neither an ISO-8601 instant with an offset nor a YYYY-MM-DD date (read as UTC)',
    known: ['since=2026-11-01', 'until=2026-11-01T12:00:00Z'],
    fix: AUDIT_BOUND_FIX,
  });
};

/**
 * A query with its bounds normalised to ISO instants, or refused. Every store calls it before it
 * reads, so a bound no store can read is an error in both — never "no bound" in one of them.
 */
export function auditWindow(subject: string, query: AuditQuery): AuditQuery {
  return {
    ...query,
    ...(query.since === undefined ? {} : { since: boundOf(subject, 'since', query.since) }),
    ...(query.until === undefined ? {} : { until: boundOf(subject, 'until', query.until) }),
  };
}

/**
 * Whether one entry answers a query, `before` and `limit` aside — the memory log's filter, and the
 * check `/admin/audit` runs again on whatever a log of an app's own returned. A bound that does not
 * parse matches nothing: this predicate fails closed.
 */
export const auditEntryMatches = (entry: AuditEntry, query: AuditQuery): boolean =>
  (query.entity === undefined || entry.entity === query.entity) &&
  (query.entityId === undefined || entry.entityId === query.entityId) &&
  (query.actorId === undefined || entry.actor.id === query.actorId) &&
  (query.orgId === undefined || entry.actor.orgId === query.orgId) &&
  (query.outcome === undefined || entry.outcome === query.outcome) &&
  (query.requestId === undefined || entry.requestId === query.requestId) &&
  (query.unfinished !== true || (entry.started === true && entry.unfinished === true)) &&
  (query.since === undefined || Date.parse(entry.at) >= Date.parse(query.since)) &&
  (query.until === undefined || Date.parse(entry.at) < Date.parse(query.until)) &&
  (query.changes !== true || !isAllowedRead(entry));

/** Where the page after `entries` starts, or `null` for an empty page. */
export const auditCursorOf = (entries: readonly AuditEntry[]): AuditCursor | null => {
  const last = entries[entries.length - 1];
  return last === undefined ? null : { at: last.at, id: last.id };
};

/** `-1` when `a` is NEWER than `b`: the trail's one order, `at` then `id`, both descending. */
const newestFirst = (a: AuditCursor, b: AuditCursor): number =>
  a.at === b.at ? (a.id === b.id ? 0 : a.id > b.id ? -1 : 1) : a.at > b.at ? -1 : 1;

export function auditEntry(draft: AuditDraft, id: string, at: Date): AuditEntry {
  return {
    id,
    at: at.toISOString(),
    requestId: draft.requestId,
    actor: {
      id: draft.actor.id,
      roles: draft.actor.roles ?? [],
      ...(draft.actor.orgId === undefined ? {} : { orgId: draft.actor.orgId }),
    },
    operation: draft.operation,
    kind: draft.kind,
    entity: draft.entity,
    entityId: draft.entityId ?? null,
    permission: draft.permission,
    outcome: draft.outcome,
    reason: draft.reason,
    diff: draft.diff ?? [],
    ...(draft.started === true ? { started: true as const } : {}),
    ...(draft.startId === undefined ? {} : { startId: draft.startId }),
  };
}

export function memoryAuditLog(opts: AuditLogOptions = {}): AuditLog {
  const now = opts.now ?? ((): Date => new Date());
  const nextId = opts.nextId ?? ((): string => crypto.randomUUID());
  // `log.length > NaN` is false for every length, so a capacity that is not a number does not make
  // the ring bigger — it removes the ring, and this buffer then grows for the life of the process.
  // At least 1, because a ring that keeps nothing is an audit log that records nothing.
  const capacity = finiteCount(SUBJECT, 'capacity', opts.capacity ?? 1000, 1);
  const sinks = opts.sinks ?? [];
  const log: AuditEntry[] = [];

  return {
    kind: 'memory',
    async append(draft, stored): Promise<AuditEntry> {
      // Timestamp first: the entry is stamped when it happened, not when the id generator
      // got around to it.
      const at = now();
      const entry = auditEntry(draft, nextId(), at);
      log.push(entry);
      if (log.length > capacity) log.splice(0, log.length - capacity);
      stored?.(entry);
      for (const sink of sinks) await sink.write(entry);
      return entry;
    },
    async entries(asked = {}): Promise<readonly AuditEntry[]> {
      const query = auditWindow(SUBJECT, asked);
      const limit = auditLimit(SUBJECT, query);
      const before = query.before;
      // Insertion order reversed IS newest first, ties included: two entries of one millisecond
      // read in the order they were written, which an id drawn at random could not promise.
      const at = before === undefined ? -1 : log.findIndex((entry) => entry.id === before.id);
      const older =
        before === undefined
          ? log
          : at >= 0
            ? log.slice(0, at)
            : log.filter((entry) => newestFirst(before, entry) < 0);
      const ended = new Set(log.map((entry) => entry.startId));
      return older
        .map((entry) =>
          entry.started !== true || ended.has(entry.id)
            ? entry
            : { ...entry, unfinished: true as const },
        )
        .filter((entry) => auditEntryMatches(entry, query))
        .reverse()
        .slice(0, limit);
    },
    atomic: (run) => run(),
  };
}

/**
 * "Is this field unchanged?", TOTAL over every value a row can hold.
 *
 * `JSON.stringify(a) === JSON.stringify(b)` was neither: it THROWS on a bigint, and `money()` puts
 * one on the row (`widget-value.ts` — Postgres `bigint` minor units). Two distinct
 * `{ minor, currency }` objects are never `===`, so every update of a money-bearing row reached
 * that branch and raised. `crud.ts` calls `diffRows` inside the argument to `ctx.audit.append`,
 * AFTER `repo.update()` has committed — so the write landed, the caller got an uncoded
 * `TypeError`, and the audit log recorded nothing at all.
 *
 * `canonicalJson` is tier 0, already a dependency, and already this repo's answer to exactly this
 * question (`packages/manifest/src/diff-routes.ts` asks it of a route descriptor). It is injective
 * per type, so `1000n` and `1000` stay two values rather than folding into one unchanged field.
 */
const same = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  if (a === null || b === null || a === undefined || b === undefined) return false;
  return canonicalJson(a) === canonicalJson(b);
};

/**
 * Shallow field-by-field diff of the row before and after a mutation. Only changed fields
 * appear — a diff nobody can read is a diff nobody reads. Sensitive fields are recorded as
 * having changed, with their values replaced.
 */
export function diffRows(
  before: AdminRow | null,
  after: AdminRow | null,
  opts: { readonly redact?: readonly string[] } = {},
): readonly AuditFieldDiff[] {
  const redact = new Set(opts.redact ?? []);
  const names = new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})]);
  const out: AuditFieldDiff[] = [];

  for (const field of [...names].sort()) {
    const from = before === null ? undefined : before[field];
    const to = after === null ? undefined : after[field];
    if (same(from, to)) continue;
    out.push(
      redact.has(field)
        ? {
            field,
            before: from === undefined ? undefined : REDACTED,
            after: to === undefined ? undefined : REDACTED,
          }
        : { field, before: from, after: to },
    );
  }
  return out;
}

/** The draft for a denied attempt. Denials are the entries an auditor actually wants. */
export function deniedDraft(input: {
  readonly requestId: string;
  readonly actor: AdminActor;
  readonly operation: string;
  readonly kind: 'operation' | 'action';
  readonly entity: string;
  readonly entityId?: string | null;
  readonly decision: AdminDecision;
}): AuditDraft {
  return {
    requestId: input.requestId,
    actor: input.actor,
    operation: input.operation,
    kind: input.kind,
    entity: input.entity,
    entityId: input.entityId ?? null,
    permission: input.decision.permission,
    outcome: 'denied',
    reason: input.decision.reason,
    diff: [],
  };
}
