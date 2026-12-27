// The shared, pre-policy result window one query id is served from: how it is built, how it is
// read once for N subscribers, and how one that is known to be wrong is replaced. The authz
// decision is never here — `live-query.ts` owns that, once per subscriber, over what this returns.

import type { LiveReadPhase } from '@ultimat3/query';
import { tenantColumnOfTable } from './change-tenant';
import { WindowReadTimeoutError } from './errors';
import type { JsonValue, LiveRow, RowPatch } from './json';
import type {
  LiveQueryDefinition,
  LiveSubscription,
  PreparedWindow,
  SnapshotResult,
} from './live-contract';
import type { IncrementalMatcher, SubscriptionShape } from './matcher-bridge';
import type { Scheduler } from './thundering-herd';
import { timeoutScheduler } from './thundering-herd';
import { diffWindows } from './window-diff';
import { WindowLock } from './window-lock';
import { moveRows, placeOf, stateOf } from './window-version';

/**
 * How long the SHARED read may hold the slot before it is released. On by default and with no
 * "off" spelling: a shared read with no deadline is exactly the defect this closes — one
 * `definition.snapshot` that never settles pinned `entry.reading` for the life of the process and
 * every later cold subscriber joined a promise nothing would resolve. A caller that wants a longer
 * one names a bigger number.
 */
export const DEFAULT_READ_DEADLINE_MS = 30_000;

/**
 * The most a read made for a change or a repair may take of it. It holds the window's lane and is made
 * again when it fails (`live-retry.ts`), so one lost with its connection is given up for a new one
 * soon. No shorter than the `sync` role lets a statement run.
 */
export const REREAD_DEADLINE_MS = 10_000;

export interface EntryOptions {
  /** Non-finite or non-positive falls back to the default — `0` cannot mean both "now" and "never". */
  readonly readDeadlineMs?: number | undefined;
  /** Injected so a deadline is provable without waiting for one. */
  readonly schedule?: Scheduler | undefined;
}

export interface QueryEntry {
  readonly qid: string;
  readonly definition: LiveQueryDefinition;
  readonly input: JsonValue;
  /**
   * The org this window is read for and patched for — its subscribers' own, `null` for subscribers
   * that carry none. Part of `qid`, so two orgs on one `(query, input)` are two entries.
   */
  readonly tenant: string | null;
  /** Told to the client on every snapshot: the identity scope its rows belong under. */
  readonly rowEntity: string | null;
  /** The record key a row travels under; `null` = its `id` (a plain table). */
  readonly rowKey: ((row: LiveRow) => string) | null;
  /** `tenantTables` required here: a window the registry builds always names them. */
  readonly shape: SubscriptionShape & { readonly tenantTables: readonly string[] };
  readonly matcher: IncrementalMatcher;
  readonly subscribers: Map<string, LiveSubscription>;
  /**
   * The shared, *pre-policy* result window. One per query id, bounded by the query's `limit`, and
   * the reason the matcher can run once for N subscribers: the read is shared, the authz is not.
   * Written by `moveRows` alone (`window-version.ts`).
   */
  rows: readonly LiveRow[];
  /** The change position `rows` holds: every change up to it, and perhaps some after it. */
  lsn: string;
  /**
   * This window is known to have missed at least one change, so patching it would compound the
   * error. Set when the change stream skipped a sequence and when a matcher reports it lost the
   * window's tail; cleared by the read that replaces the rows. It is *not* a subscriber's desync —
   * that is per socket, and this is the window every one of them shares.
   */
  stale: boolean;
  /** Serial lane over `rows`/`lsn`. Every fanout and every window assignment takes its turn here. */
  readonly lock: WindowLock;
  /** The read in flight, shared by every subscriber that arrives during it. `null` between reads. */
  reading: PendingRead | null;
  /**
   * Reads issued against this entry, ever. It is the ORDER of two reads, which nothing else here
   * can answer: a definition with no lsn provider returns `''` from every snapshot.
   */
  generation: number;
  /** The newest read settled into `rows`, or discarded as behind them. `0` before the first. */
  applied: number;
  readonly readDeadlineMs: number;
  readonly schedule: Scheduler;
  /**
   * The newest subscriber's `traceparent`, raw (`noteTraceparent`). A subscribe's read is that
   * trace's child; a re-run a change forced LINKS to it. One per window, because the read is: N
   * subscribers share one read, and it can parent on one trace only.
   */
  traceparent: string | null;
}

/**
 * One read and which read it is. They are one fact — a joiner needs the promise AND the generation
 * it will have to compare against when it lands — and two fields on the entry is two writes a later
 * edit can separate.
 */
export interface PendingRead {
  readonly generation: number;
  readonly result: Promise<SnapshotResult>;
}

/** What a subscriber does to a read for a change that it has to wait for: `startRead`'s own. */
const hurries = new WeakMap<PendingRead, () => void>();

export function queryEntry(
  qid: string,
  definition: LiveQueryDefinition,
  input: JsonValue,
  matcher: IncrementalMatcher,
  options?: EntryOptions & {
    readonly tenant?: string | null;
    /**
     * What `prepare` resolved for this input. Its row scope is taken as given, never looked up
     * again by input: a bounded cache another subscribe evicted in between answers nothing.
     */
    readonly prepared?: PreparedWindow | undefined;
  },
): QueryEntry {
  const tenant = options?.tenant ?? null;
  // The matcher knows the dependency set this *input* produced; `definition.entities` is the
  // static declaration and can only be a superset of it. Preferring the matcher is what lets a
  // definition built from a real query carry no static list at all.
  const entities = matcher.entities.length > 0 ? matcher.entities : definition.entities;
  // `stale` is written from four modules; an accessor is the one place every write passes, so the
  // registry's owing set (`live-entries.ts`) is kept here rather than found by a walk per change.
  let stale = false;
  let watch: StaleWatch | null = null;
  const entry: QueryEntry = {
    qid,
    definition,
    input,
    tenant,
    // Resolved with the matcher, from the same build: `prepare` has already run, so a definition
    // that compiles its shape per input can answer.
    ...rowScope(definition, input, options?.prepared),
    shape: {
      qid,
      entities,
      // The window's own tenant, and nothing else: a change in another org is dropped before any
      // predicate runs. Never an input property spelled `orgId` — the read runs under `tenant`
      // alone, so filtering by anything else drops changes that read returns (`change-tenant.ts`).
      orgId: tenant,
      // Resolved once per window, so `canAffect` refuses a tenant-less change on these with a
      // lookup in a short list rather than a registry walk per change.
      tenantTables: entities.filter((table) => tenantColumnOfTable(table) !== null),
      ...(definition.columns ? { columns: definition.columns } : {}),
    },
    matcher,
    subscribers: new Map(),
    rows: [],
    lsn: '',
    get stale(): boolean {
      return stale;
    },
    set stale(value: boolean) {
      if (value === stale) return;
      stale = value;
      watch?.(entry, value);
    },
    lock: new WindowLock(),
    reading: null,
    generation: 0,
    applied: 0,
    readDeadlineMs: usableDeadline(options?.readDeadlineMs),
    schedule: options?.schedule ?? timeoutScheduler,
    traceparent: null,
  };
  watchers.set(entry, (next, holder) => {
    if (holder === undefined || watch === holder) watch = next;
  });
  return entry;
}

/** Told every time an entry's `stale` actually moves — never for a write of the same value. */
export type StaleWatch = (entry: QueryEntry, stale: boolean) => void;

/** How each entry `queryEntry` built takes its one watcher. Weak: an entry is never kept by it. */
const watchers = new WeakMap<QueryEntry, (watch: StaleWatch | null, holder?: StaleWatch) => void>();

/**
 * Hand `entry`'s `stale` transitions to `watch` (`null` stops them) — only if `holder` is the one
 * watching now, when given, so an owner letting go never detaches its successor. `false` for an
 * entry `queryEntry` did not build: a hand-written literal has no accessor to report through, so
 * its owner must keep reading the field.
 */
export function watchStale(
  entry: QueryEntry,
  watch: StaleWatch | null,
  holder?: StaleWatch,
): boolean {
  const attach = watchers.get(entry);
  if (attach === undefined) return false;
  attach(watch, holder);
  return true;
}

/**
 * The identity scope an entry's rows travel under: what `prepare` resolved when it answered, else
 * asked of the definition by input. Only a scope the definition states — one with no `rowEntity`
 * sends none, whatever it resolved.
 */
function rowScope(
  definition: LiveQueryDefinition,
  input: JsonValue,
  prepared: PreparedWindow | undefined,
): Pick<QueryEntry, 'rowEntity' | 'rowKey'> {
  const entity = definition.rowEntity;
  const key = definition.rowKey;
  return {
    rowEntity:
      entity === undefined ? null : prepared ? prepared.rowEntity : (entity(input) ?? null),
    rowKey: key === undefined ? null : prepared ? prepared.rowKey : (key(input) ?? null),
  };
}

/**
 * Remember the subscriber's `traceparent` for the window's next read. Bounded and never parsed
 * here: a value is either a string a W3C header could be or it is dropped, and `traceLiveRead`
 * ignores one that does not parse — telemetry never fails a subscribe.
 */
export function noteTraceparent(entry: QueryEntry, traceparent: string | null | undefined): void {
  if (typeof traceparent === 'string' && traceparent.length <= TRACEPARENT_MAX) {
    entry.traceparent = traceparent;
  }
}

/** `00-<32>-<16>-<2>` is 55 characters; anything far past it is not one. */
const TRACEPARENT_MAX = 128;

/** What a read did to the window it landed in. */
export interface Landing {
  /** From the rows that stood there to the ones it returned: what a page on the window is owed. */
  readonly moved: readonly RowPatch[];
  /** Where the window stood in the change stream before it. */
  readonly from: string;
  /** The rows that stood there: what every page on the window was sent. */
  readonly before: readonly LiveRow[];
}

/**
 * The window this subscriber is served from, read once per entry. A subscriber arriving while
 * another's read is in flight joins that read rather than issuing its own — N cold subscribers on
 * one query id being N reads is the shared window not existing.
 *
 * The result lands in the lane, and never backwards. A snapshot that resolved after a newer change
 * had already been fanned out would rewind every later subscriber to rows the window has moved
 * past, so a stale read is discarded and its caller is served from the newer window instead.
 *
 * `tell` runs in the lane, right after a read replaced rows that pages are open on: they were sent
 * the old ones, and nothing else would say so.
 */
export async function fillWindow(
  entry: QueryEntry,
  tell?: (landing: Landing) => Promise<void>,
): Promise<FilledWindow> {
  let landed: FilledWindow['landed'] = null;
  for (let attempt = 0; ; attempt += 1) {
    // Read before `startRead` clears it: a second caller arriving during the read joins it and is
    // not the one that forced it, which is what keeps one forced read from becoming N.
    const forced = entry.stale;
    // One made for a change stands in the node's line, with the lane. Now a subscriber waits for it.
    if (entry.reading !== null) hurries.get(entry.reading)?.();
    const pending = forced || entry.reading === null ? startRead(entry, 'snapshot') : entry.reading;
    const result = await pending.result;
    const again = await entry.lock.run(async () => {
      // Two rules, and neither can stand in for the other. Against another READ it is identity —
      // the same check `startRead` makes on `entry.reading` one function down, and the one
      // `packages/cache/src/single-flight.ts` makes for the same reason — because an lsn cannot
      // order two reads at all: a definition with no lsn provider answers `''` for both, and
      // `'' >= ''` let the older one overwrite the gap repair the newer one had just landed, with
      // `stale` already cleared by its issue and therefore nothing left to re-read. Against a
      // CHANGE it is still the lsn, because a fanout moved `entry.lsn` forwards while this read was
      // in flight and rewinding to what the read saw hands that subscriber rows the fanout has
      // moved past — except for a forced read, which was issued *because* what is under it is
      // wrong, and for the FIRST read, which has no window under it to rewind: a fanout never
      // patches a window no read has landed in (`live-fanout.ts`), it marks it stale instead.
      const first = entry.applied === 0;
      if (isNewestRead(entry, pending) && (forced || first || result.lsn >= entry.lsn)) {
        const landing = applyRead(entry, pending, result);
        // A forced read outranks a first one: what it replaced was known to be wrong.
        landed = forced || landed === 'forced' ? 'forced' : first ? 'first' : landed;
        // Forced with nothing moved, the pages marked with it are still owed the window. What moved is
        // told with nobody here too: it is retained for a page that is away.
        const owed = forced || landing.moved.length > 0;
        if (owed && (!first || entry.subscribers.size > 0)) await tell?.(landing);
      } else if (isNewestRead(entry, pending)) {
        // Discarded: the window is already past this answer. Settled all the same, or `applied`
        // reads as a read still out and no repair ever trusts this window again.
        entry.applied = pending.generation;
      }
      // A change reached this window while its first read was in flight and could not be folded,
      // so what just landed may predate it: read once more before serving anyone a partial window.
      return first && entry.stale && attempt < COLD_REREADS;
    });
    const { rows, lsn } = entry;
    if (!again) return { rows, version: stateOf(entry).version, lsn, landed };
  }
}

/**
 * The window a caller is served from, and whether THIS call put a read into it. `landed` is what
 * decides the retained ring's floor (`change-buffer.ts`): `null` is a window that was already
 * filled — its patch history is still true, and flooring it would evict every other subscriber's.
 */
export interface FilledWindow {
  readonly rows: readonly LiveRow[];
  readonly version: number;
  readonly lsn: string;
  readonly landed: 'first' | 'forced' | null;
}

/**
 * How many times a cold window re-reads because writes kept landing during its read. Bounded: a
 * table written faster than it can be read would otherwise never serve a subscriber, and after the
 * bound the window stays `stale`, so the next change re-reads it anyway.
 */
const COLD_REREADS = 3;

/**
 * The same replacement, for a caller that is already holding the lane. A fanout cannot call
 * `fillWindow` — that takes the entry's own lane, and a lane is not reentrant — so the one path
 * that repairs a stale window mid-fanout is spelled here rather than deadlocking on the other.
 * Whoever calls it owes every page on the window what `moved`, or the window whole.
 */
export async function readInLane(entry: QueryEntry): Promise<Landing> {
  // A change asked for this read, not a subscriber: it links to the window's trace (`rerun`).
  const pending = startRead(entry, 'rerun');
  const result = await pending.result;
  // Same identity rule as `fillWindow`: a read issued before this one may still be in flight, and
  // whichever was issued LAST is the one the window keeps.
  if (isNewestRead(entry, pending)) return applyRead(entry, pending, result);
  return { moved: [], from: entry.lsn, before: entry.rows };
}

/** `readInLane` for a caller outside this package, who sends every page the window whole. */
export async function refillWindowInLane(entry: QueryEntry): Promise<void> {
  await readInLane(entry);
}

/** Is this the newest read to have landed? An older one's rows are behind the window, not on it. */
function isNewestRead(entry: QueryEntry, pending: PendingRead): boolean {
  return pending.generation > entry.applied;
}

function applyRead(entry: QueryEntry, pending: PendingRead, result: SnapshotResult): Landing {
  const { rows, rowKey, lsn: from } = entry;
  entry.applied = pending.generation;
  if (result.lsn > from) entry.lsn = result.lsn;
  const moved = diffWindows(rows, result.rows, { lsn: entry.lsn, rowKey });
  moveRows(entry, result.rows, moved.length > 0);
  return { moved: placed(entry, moved), from, before: rows };
}

/** `patches` as of the window they left behind, which is where a page that folds them stands. */
export const placed = (entry: QueryEntry, patches: readonly RowPatch[]): readonly RowPatch[] => {
  if (!stateOf(entry).byRead) return patches;
  const lsn = placeOf(entry);
  return patches.map((patch) => (patch.lsn === lsn ? patch : { ...patch, lsn }));
};

function usableDeadline(declared: number | undefined): number {
  if (declared === undefined) return DEFAULT_READ_DEADLINE_MS;
  return Number.isFinite(declared) && declared > 0 ? declared : DEFAULT_READ_DEADLINE_MS;
}

/**
 * Publishes the in-flight read, and clears it as it settles — the share is per read, not a cache.
 *
 * The deadline frees the SLOT, so the next caller issues its own read instead of joining a corpse, and
 * tells the read that nobody waits for it (`SnapshotArgs.signal`). A statement ends by it; a read that
 * does not is still out, and is counted as one until it is over (`read-places.ts`).
 */
function startRead(entry: QueryEntry, phase: LiveReadPhase): PendingRead {
  // Cleared here rather than when the read lands: the read about to be issued is the one that
  // answers the staleness, so a second caller must join it instead of forcing another.
  entry.stale = false;
  entry.generation += 1;

  const afterMs =
    phase === 'rerun' ? Math.min(entry.readDeadlineMs, REREAD_DEADLINE_MS) : entry.readDeadlineMs;
  const expired = new AbortController();
  let expire: () => void = noop;
  let arm: () => void = noop;
  const deadline = new Promise<never>((_resolve, reject) => {
    // Assigned synchronously — a Promise executor runs before the constructor returns — so `done`
    // can never fire against the placeholder and leave a timer armed.
    const giveUp = (): void => {
      // The same restoration `readSnapshot`'s catch makes, and for the same reason: a read that
      // did not answer must not leave the window looking authoritative. Unconditional even when a
      // NEWER read already holds the slot, which can only cost one extra read — over-reading is
      // safe here and under-reading is the divergence `stale` exists to prevent.
      entry.stale = true;
      const late = new WindowReadTimeoutError({ qid: entry.qid, afterMs });
      reject(late);
      expired.abort(late);
    };
    arm = () => {
      expire();
      expire = entry.schedule(giveUp, afterMs);
    };
    arm();
  });
  const hurried = new AbortController();
  let begun = false;
  const begin = (): void => {
    begun = true;
    // What it waited in the line was for others: a read has its whole time from here.
    arm();
  };
  const line: InLine = { hurried: hurried.signal, begin };
  const read = readSnapshot(entry, phase, expired.signal, line);

  const reading: PendingRead = {
    generation: entry.generation,
    // A race, not just an eviction: freeing the slot alone would leave every caller ALREADY joined
    // awaiting a promise nothing settles. `Promise.race` subscribes to both, so a read that
    // rejects AFTER losing the race is still handled and never surfaces as an unhandled rejection.
    result: Promise.race([read, deadline]),
  };
  entry.reading = reading;
  hurries.set(reading, () => {
    if (begun || hurried.signal.aborted) return;
    arm();
    hurried.abort();
  });

  const done = (): void => {
    // An armed timer per completed read keeps the process alive and is a leak in its own right.
    expire();
    // Identity, never presence — the rule the deadline makes load-bearing rather than merely
    // careful: a read that answers after its deadline released the slot must not clear whatever
    // holds it now, or that newer read's joiners share a promise the entry no longer answers for.
    if (entry.reading === reading) entry.reading = null;
  };
  void reading.result.then(done, done);
  return reading;
}

/** A read on its way to a place: told when a subscriber comes to wait for it, and to say that it has one. */
interface InLine {
  readonly hurried: AbortSignal;
  readonly begin: () => void;
}

/**
 * The definition's read, with the staleness put back when it does not answer.
 *
 * Clearing the mark on the way in and never restoring it was the gap repair happening once and
 * never again: the snapshot that was going to replace an invalidated window rejects — the pool is
 * exhausted by the same incident that caused the gap — and the entry is left unmarked over rows it
 * is known to have missed a change on. Nothing re-reads, `#resnapshot` serves every desynced
 * subscriber out of that divergent window and clears their marks, and the divergence `stale` exists
 * to prevent is now permanent and silent. `async` so a definition that throws synchronously takes
 * the same path as one that rejects.
 */
async function readSnapshot(
  entry: QueryEntry,
  phase: LiveReadPhase,
  signal: AbortSignal,
  line: InLine,
): Promise<SnapshotResult> {
  const { input, tenant, traceparent } = entry;
  const state = stateOf(entry);
  const read = async (): Promise<SnapshotResult> =>
    await entry.definition.snapshot({ input, tenant, traceparent, phase, signal });
  const inTurn = async (): Promise<SnapshotResult> => {
    line.begin();
    const open = entry.subscribers.size > 0 || state.arriving > 0;
    // Its pages went while it stood in the line, and the window with them: nobody is owed a read.
    return open ? await read() : { rows: entry.rows, lsn: '' };
  };
  try {
    // One for a change holds the lane, and so holds up a page that is on its way here: as good as asked.
    const asked = state.arriving > 0 ? 'snapshot' : phase;
    const placed = state.places?.run(entry.definition, asked, signal, inTurn, line.hurried);
    return await (placed ?? read());
  } catch (error) {
    // Given up, it was marked then, and what was read since may have answered it.
    if (!signal.aborted) entry.stale = true;
    throw error;
  }
}

const noop = (): void => undefined;
