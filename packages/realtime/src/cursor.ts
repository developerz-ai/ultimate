// Reconnect. The highest-risk surface in the framework: a deploy drops N sockets at once and
// every one of them asks "what changed since X?". The cursor exists to make that answer cheap,
// and the budget exists to make the expensive answer (a snapshot) the *chosen* one, not the
// accidental one. See README "Reconnect is the hard part".

import { type Clock, systemClock } from '@ultimat3/core/page';
import type { LiveRow, RowPatch } from './json';
import { CursorStaleError } from './page-errors';

/** Ids are bounded so a cursor stays small enough to ship on every `subscribe` frame. */
export const CURSOR_ID_LIMIT = 512;

/**
 * The longest `sig` the wire reads. The node mints 44 characters (`cursor-sign.ts`); the ceiling is
 * here, not there, because the decoder is a page module and the signer must never be one.
 */
export const CURSOR_SIG_MAX = 64;

/** What a `sig` may be spelled with. */
const CURSOR_SIG = /^[a-z0-9:]+$/;

/**
 * What the decoder keeps of a `sig` that was SENT and is no sig: one character outside the sig
 * alphabet, so it is no node's signature and verifies for nobody (`cursor-sign.ts` refuses it).
 */
export const CURSOR_SIG_MALFORMED = '!';

/**
 * A wire value as a `sig`. Only an ABSENT key is no sig — a client older than the signature. A
 * present value that is no sig (wrong type, `null`, too long, another alphabet) is never read as
 * absent: only the node mints one, so no honest client sends it, and dropping it would let a
 * tampered cursor pass as a legacy one with its ids trusted. It becomes `CURSOR_SIG_MALFORMED` —
 * bounded, and a cold start rather than a refused frame.
 */
export function wireSig(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length > CURSOR_SIG_MAX) return CURSOR_SIG_MALFORMED;
  return CURSOR_SIG.test(value) ? value : CURSOR_SIG_MALFORMED;
}

/**
 * What a resume decides from, and nothing else. `digest` and `count` were here until 2026-08-24
 * and were written by every snapshot, encoded and validated on every `subscribe` frame, and read
 * by nothing — the same shape `verifyDigest()` was deleted for one release earlier, one field
 * down. `digest` cost a `canonicalJson` plus a hash over EVERY ROW of every snapshot, paid once
 * per live query per reconnecting socket in the restart storm this package is measured on; and
 * `count` would have been wrong had it ever gained a reader, because `advance` seeds its set from
 * the already-truncated `ids`, so a delete of a row past `CURSOR_ID_LIMIT` never decremented it.
 */
export interface LiveCursor {
  readonly qid: string;
  /** Last lsn the subscriber has applied. Lexicographically comparable (see `formatLsn`). */
  readonly lsn: string;
  /** Last-seen rows by record key, which is the `id` but for some keys; truncated at `CURSOR_ID_LIMIT`. */
  readonly ids: readonly string[];
  readonly at: number;
  /**
   * The node's signature over `{ qid, lsn, ids, subscriber }` — never `at`, which is the client's
   * clock. Minted and verified by the sync node alone (`cursor-sign.ts`, server-only); a client
   * stores the one its last frame carried and echoes it, and never computes one. `makeCursor` and
   * `advance` build a cursor WITHOUT it, so a sig cannot outlive the ids it was taken over.
   * Optional and additive, no `PROTOCOL_VERSION` bump: a node that mints none is resumed as before.
   */
  readonly sig?: string;
}

export interface ReconnectBudget {
  /** Hard ceiling on replayed patches, independent of the cost model. */
  readonly maxPatches: number;
  /** A cursor older than this is presumed to have drifted; re-snapshot instead of trusting it. */
  readonly maxLagMs: number;
  /** Cost of one snapshot, expressed in replayed-patch equivalents. This is the crossover point. */
  readonly snapshotCost: number;
  readonly patchCost: number;
}

/**
 * 250 patch-equivalents per snapshot is the measured-intent default: a bounded `orderBy + limit`
 * snapshot is one indexed query, a patch is one buffer read plus one frame. Replaying more than
 * ~250 patches costs more wall-clock *and* more client work than starting over.
 */
export const defaultReconnectBudget: ReconnectBudget = {
  maxPatches: 500,
  maxLagMs: 5 * 60_000,
  snapshotCost: 250,
  patchCost: 1,
};

/**
 * Why a resume replayed or re-read. `signature-mismatch`: the cursor carries no sig the node minted
 * for it — none, another's, or a forged one — so its ids are not rows this subscriber is known to
 * hold, and it cold-starts (`CursorTrust`, `onCursorRefused`).
 */
export type ResumeReason =
  | 'in-window'
  | 'unknown-query'
  | 'out-of-window'
  | 'lag-exceeded'
  | 'budget-exceeded'
  | 'signature-mismatch';

export interface ResumeDecision {
  readonly resnapshot: boolean;
  readonly reason: ResumeReason;
  /** Replay cost in patch-equivalents, for logs and the reconnect benchmark. */
  readonly cost: number;
}

/** Retained-change source behind a resume. Implemented by `RingChangeBuffer` in the replicator. */
export interface ResumeSource {
  append(qid: string, patch: RowPatch): void;
  /** Patches strictly after `lsn`, or `null` when the gap is not covered by the retained window. */
  since(qid: string, lsn: string): RowPatch[] | null;
  headLsn(qid: string): string | null;
  /**
   * The last subscriber of this query went away, so nothing will ever resume from its retained
   * patches. Optional because a source may retain nothing; the registry calls it when it drops
   * the entry, which is the only moment anything knows the window is unreachable.
   */
  forget?(qid: string): void;
  /**
   * The window behind `qid` was read at `lsn`, so what is retained for it is complete from there
   * and from nowhere earlier; `exclusive` refuses a cursor exactly at it (a forced re-read), `sole`
   * answers that cursor and no other below the first patch (a read with no position behind it).
   * Optional for `forget`'s reason. When it is called, and why, is one rule: `change-buffer.ts`.
   */
  floorAt?(
    qid: string,
    lsn: string,
    options?: { readonly exclusive?: boolean; readonly sole?: boolean },
  ): void;
}

export type ResumeResult<R extends LiveRow = LiveRow> =
  | { readonly kind: 'delta'; readonly patches: readonly RowPatch[]; readonly cursor: LiveCursor }
  | { readonly kind: 'snapshot'; readonly rows: readonly R[]; readonly cursor: LiveCursor };

export interface ResumeDeps<R extends LiveRow = LiveRow> {
  readonly source: ResumeSource;
  /** Bounded re-read of the query at a current lsn. Omit only if a stale cursor should throw. */
  readonly snapshot?: (qid: string) => Promise<{ rows: readonly R[]; lsn: string }>;
  readonly budget?: ReconnectBudget;
  readonly clock?: Clock;
}

export function makeCursor(
  qid: string,
  lsn: string,
  rows: readonly LiveRow[],
  now: number,
  rowKey: ((row: LiveRow) => string) | null = null,
): LiveCursor {
  return {
    qid,
    lsn,
    ids: rows.slice(0, CURSOR_ID_LIMIT).map((row) => (rowKey === null ? row.id : rowKey(row))),
    at: now,
  };
}

export function shouldResnapshot(
  cursor: LiveCursor,
  available: readonly RowPatch[] | null,
  now: number,
  budget: ReconnectBudget = defaultReconnectBudget,
): ResumeDecision {
  if (available === null) {
    return { resnapshot: true, reason: 'out-of-window', cost: budget.snapshotCost };
  }
  if (now - cursor.at > budget.maxLagMs) {
    return { resnapshot: true, reason: 'lag-exceeded', cost: budget.snapshotCost };
  }
  const cost = available.length * budget.patchCost;
  if (available.length > budget.maxPatches || cost > budget.snapshotCost) {
    return { resnapshot: true, reason: 'budget-exceeded', cost };
  }
  return { resnapshot: false, reason: 'in-window', cost };
}

/**
 * The reconnect entry point. Cheap path = replay the retained window. Fallback = one bounded
 * snapshot. There is deliberately no third path: WAL history traversal is what turns a rolling
 * restart into a self-inflicted outage.
 */
export async function resumeFrom<R extends LiveRow = LiveRow>(
  cursor: LiveCursor,
  deps: ResumeDeps<R>,
): Promise<ResumeResult<R>> {
  const clock = deps.clock ?? systemClock;
  const budget = deps.budget ?? defaultReconnectBudget;
  const now = clock.now().getTime();
  const available = deps.source.since(cursor.qid, cursor.lsn);
  const decision = shouldResnapshot(cursor, available, now, budget);

  if (!decision.resnapshot && available !== null) {
    const head = deps.source.headLsn(cursor.qid) ?? cursor.lsn;
    return { kind: 'delta', patches: available, cursor: advance(cursor, available, head, now) };
  }

  if (!deps.snapshot) {
    throw new CursorStaleError({ qid: cursor.qid, lsn: cursor.lsn, reason: decision.reason });
  }
  const fresh = await deps.snapshot(cursor.qid);
  return {
    kind: 'snapshot',
    rows: fresh.rows,
    cursor: makeCursor(cursor.qid, fresh.lsn, fresh.rows, now),
  };
}

/** Advance a cursor across a delta without re-reading rows: ids are patchable. */
export function advance(
  cursor: LiveCursor,
  patches: readonly RowPatch[],
  lsn: string,
  now: number,
): LiveCursor {
  // An update moves no id in or out, and it is the common change: the ids are reused as they are,
  // so a fan-out to N subscribers of a W-row window is not N rebuilds of a W-id set per change.
  if (!patches.some((patch) => patch.op !== 'update')) {
    return { qid: cursor.qid, lsn, ids: cursor.ids, at: now };
  }
  const ids = new Set(cursor.ids);
  for (const patch of patches) {
    if (patch.op === 'delete') ids.delete(patch.key ?? patch.id);
    else if (patch.op === 'insert') ids.add(patch.key ?? patch.id);
  }
  return {
    qid: cursor.qid,
    lsn,
    ids: [...ids].slice(0, CURSOR_ID_LIMIT),
    at: now,
  };
}
