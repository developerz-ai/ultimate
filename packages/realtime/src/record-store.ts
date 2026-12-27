// The page's ONE record store — Ember Data's shape: one record per `type:key`, shown in N places,
// updated once. Two layers: SYNCED is server truth (HTTP envelopes, socket frames), and the
// OVERLAY is every pending optimistic write, replayed over synced truth on every change. It is
// core's `RecordSink`, so `clientTransport` adopts into it without importing this package.

import type { ConflictPolicy, RecordRows, RecordSink, Row } from '@ultimat3/core/page';
import { finiteCount, resolveConflict } from '@ultimat3/core/page';
import { hasColumn } from './json';
import { RebaseConflictError, RecordRejectedError } from './page-errors';
import { ServerWait } from './record-await';
import { isRow, type RecordKey, recordKey } from './record-key';
import { type HeldLanding, Landings } from './record-landings';
import { WriteNames } from './record-names';
import { SyncedLayer } from './record-synced';
import { type OverlayEntry, replayOverlays, sameRow } from './record-tx';
import type { Scheduler } from './thundering-herd';

// The store's own names for a record, kept importable from here: every caller names a record
// through the store it reads.
export { DEFAULT_AWAIT_SERVER_MS } from './record-await';
export { carriedBy, type RecordKey, recordKey } from './record-key';

export type RecordListener = (changed: ReadonlySet<RecordKey>) => void;

export interface RecordStoreOptions {
  /** Where a rejected row is reported. Browser code: `console.error`, never core's `logger`. */
  readonly report?: (error: unknown) => void;
  /** How an overlay's wait for server truth is bounded. Defaults to `setTimeout`; tests inject. */
  readonly schedule?: Scheduler;
  /** How long an overlay waits for the server's row before the synced layer stands. */
  readonly awaitMs?: number;
  /**
   * The per-type cap: rows of one type the store keeps at most. Past it the least recently written
   * row no key reader holds is evicted (`SyncedLayer.trim`) — a backstop for a channel joined for
   * hours, not a view limit. Default `DEFAULT_MAX_ROWS_PER_TYPE`; `Infinity` turns it off.
   */
  readonly maxRowsPerType?: number;
  /** The cap for the types named here, over `maxRowsPerType` — a log type that runs long, say. */
  readonly maxRowsByType?: Readonly<Record<string, number>>;
}

/**
 * The per-type cap's default. A backstop against hours of a fleet feed: well above what a page
 * shows of one type (a run's 2 000 log lines): a whole-type reader loses no row it shows while its
 * type stays under its cap (past it the least recently written unheld rows go — name a bigger
 * cap for that type in `maxRowsByType`).
 */
export const DEFAULT_MAX_ROWS_PER_TYPE = 10_000;

const MAX = Number.MAX_SAFE_INTEGER;

export class RecordStore implements RecordSink {
  readonly #synced = new SyncedLayer();
  /** The overlay's answer per key: a row, or `null` for a record the overlay deleted. */
  #view = new Map<RecordKey, Row | null>();
  readonly #overlays = new Map<string, OverlayEntry>();
  /** Which keys each pending overlay wrote on its last replay — what a settle resolves over. */
  #touched = new Map<string, ReadonlySet<RecordKey>>();
  readonly #listeners = new Set<RecordListener>();
  readonly #report: (error: unknown) => void;
  #changed: Set<RecordKey> | null = null;
  #syncedMoved = false;
  /** Synced keys moved in the open batch — what an overlay awaiting server truth is checked against. */
  readonly #moved = new Set<RecordKey>();
  readonly #wait: ServerWait;
  /** Which pending overlay each write digest names — what a frame's `write` is looked up in. */
  readonly #names = new WriteNames();
  /** Server truth held behind this page's writes in flight (`afterWrites`). */
  readonly #landings: Landings;
  /** The per-type cap: every type's, then each type `maxRowsByType` names. */
  readonly #cap: number;
  readonly #caps = new Map<string, number>();

  constructor(options: RecordStoreOptions = {}) {
    this.#report = options.report ?? ((error) => console.error(error));
    // `Infinity` is "no cap": the largest count there is. `NaN` stays `NaN`, and is refused.
    const maxRowsPerType = options.maxRowsPerType ?? DEFAULT_MAX_ROWS_PER_TYPE;
    this.#cap = finiteCount('RecordStore', 'maxRowsPerType', Math.min(maxRowsPerType, MAX), 1);
    for (const [type, cap] of Object.entries(options.maxRowsByType ?? {})) {
      this.#caps.set(
        type,
        finiteCount('RecordStore', `maxRowsByType.${type}`, Math.min(cap, MAX), 1),
      );
    }
    this.#wait = new ServerWait(options.schedule, options.awaitMs);
    this.#landings = new Landings(
      (fire) => this.#wait.bound(fire),
      (error) => this.#report(error),
    );
  }

  /** The record as every holder sees it: the overlay's answer over synced truth. */
  peek(type: string, key: string): Row | undefined {
    const rk = recordKey(type, key);
    const overlaid = this.#view.get(rk);
    if (overlaid !== undefined) return overlaid ?? undefined;
    return this.#synced.get(rk);
  }

  /** Every record of one type, as seen — what a mutator's `tx.<type>.all()` walks. */
  all(type: string): readonly Row[] {
    return this.keyed(type).map(([, row]) => row);
  }

  /** `all`, with each record's key — what a whole-type reader orders by. */
  keyed(type: string): readonly (readonly [string, Row])[] {
    const prefix = `${type}:`;
    const out: (readonly [string, Row])[] = [];
    const seen = new Set<RecordKey>();
    for (const [rk, row] of this.#view) {
      if (!rk.startsWith(prefix)) continue;
      seen.add(rk);
      if (row !== null) out.push([rk.slice(prefix.length), row]);
    }
    for (const [rk, row] of this.#synced.ofType(type)) {
      if (!seen.has(rk)) out.push([rk.slice(prefix.length), row]);
    }
    return out;
  }

  /**
   * `RecordSink.adopt`: server truth, keyed by the server (it holds the entity's primary key; the
   * browser does not). Merged column by column. A structurally bad row is dropped, never merged.
   * `owner` is the joined channel whose frame carried them: it keeps them until `disown`.
   */
  adopt(type: string, rows: RecordRows, owner?: string): void {
    this.batch(() => {
      for (const [key, row] of Object.entries(rows)) {
        if (!isRow(row) || key === '') {
          this.#report(
            new RecordRejectedError({
              type,
              reason: key === '' ? 'it arrived under an empty key' : 'it is not an object',
            }),
          );
          continue;
        }
        this.merge(type, key, row);
        if (owner) this.#synced.own(recordKey(type, key), owner);
      }
    });
  }

  /** The channel `owner` was dropped: the rows only it kept are evicted (`SyncedLayer.disown`). */
  disown(owner: string): void {
    this.batch(() => {
      for (const rk of this.#synced.disown(owner)) this.#touchSynced(rk);
    });
  }

  /** `RecordSink.remove`: the server says these records are gone, for every holder at once. */
  remove(type: string, keys: readonly string[]): void {
    this.batch(() => {
      for (const key of keys) {
        const rk = recordKey(type, key);
        if (this.#synced.remove(rk)) this.#touchSynced(rk);
      }
    });
  }

  /** The server's row alone — no overlay, no notification. What the persister writes to disk. */
  synced(type: string, key: string): Row | undefined {
    return this.#synced.get(recordKey(type, key));
  }

  /**
   * Rows put back from disk before the socket connects. Inserted only where the server has not
   * already answered, and PROVISIONAL: stale until confirmed, so the first server row for that key
   * replaces it outright rather than merging a column the server has since dropped.
   */
  restore(type: string, rows: RecordRows): void {
    this.batch(() => {
      for (const [key, row] of Object.entries(rows)) {
        const rk = recordKey(type, key);
        if (!isRow(row) || key === '') continue;
        if (this.#synced.restore(rk, row, type)) this.#touchSynced(rk);
      }
    });
  }

  /** One server write, merged column by column (`SyncedLayer.merge`). */
  merge(type: string, key: string, columns: Row): Row {
    const rk = recordKey(type, key);
    const { row, changed } = this.#synced.merge(rk, columns, type);
    if (changed) {
      this.#touchSynced(rk);
    } else if (this.#overlays.size > 0) {
      // Unchanged is still an answer: an overlay awaiting server truth for this row — or still in
      // flight, and about to — gets it here.
      this.batch(() => {
        this.#moved.add(rk);
        this.#syncedMoved = true;
      });
    }
    return row;
  }

  /**
   * Takes each column off a record that one of `shown` says is gone, as `undefined`, and none of them
   * has: the one way a column leaves a record that is held.
   */
  withdraw(rk: RecordKey, shown: readonly Row[]): void {
    const row = { ...this.#synced.get(rk) };
    const lost = Object.keys(row).filter(
      (name) =>
        shown.some((each) => Object.hasOwn(each, name)) &&
        !shown.some((each) => hasColumn(each, name)) &&
        delete row[name],
    );
    if (lost.length) {
      this.#synced.set(rk, row);
      this.#touchSynced(rk);
    }
  }

  retain(type: string, key: string): void {
    this.#synced.retain(recordKey(type, key));
  }

  /** The last holder leaving evicts the synced record — unless a joined channel still keeps it. */
  release(type: string, key: string): void {
    const rk = recordKey(type, key);
    if (this.#synced.release(rk)) this.#touchSynced(rk);
  }

  /** Every record of `type` is shown by one reader: none is evicted while it is held. */
  retainType(type: string): void {
    this.#synced.retainType(type);
  }

  /** The last type hold leaving evicts the rows it alone kept (`SyncedLayer.releaseType`). */
  releaseType(type: string): void {
    this.batch(() => {
      for (const rk of this.#synced.releaseType(type)) this.#touchSynced(rk);
    });
  }

  /**
   * An optimistic write, visible to every holder before this returns. `apply` is the mutator's
   * pure `local` half: it is REPLAYED over synced truth whenever synced truth moves, which is what
   * makes two pending writes on one row land in order over a server update.
   */
  push(key: string, apply: OverlayEntry['apply'], policy: ConflictPolicy): void {
    this.batch(() => {
      this.#overlays.set(key, { key, apply, policy });
      this.#replay();
    });
    this.#names.name(key, (named) => this.#overlays.has(named));
  }

  /** Take the write back — the server refused it. Everything behind it replays without it. */
  drop(key: string): void {
    this.#wait.forget(key);
    this.batch(() => {
      if (this.#forget(key)) this.#replay();
    });
  }

  /**
   * The server took the write, and its records were adopted BEFORE this runs (the transport adopts
   * inside the call), so the overlay is dropped over truth that already carries it: no flicker.
   * A non-default policy decides each record the write touched, local view against server row.
   *
   * `carried` is the answer's own records. A row the write touched that the answer did NOT carry
   * (an action that returns a view, not the entity) has no server truth yet: dropping the overlay
   * would show the pre-write value until a frame arrives. So the overlay waits for that row's next
   * server write, bounded by `awaitMs`, after which the synced layer stands — unless the server
   * already reached it while the write was in flight.
   */
  settle(key: string, carried?: ReadonlySet<RecordKey>): void {
    const entry = this.#overlays.get(key);
    if (entry === undefined) return;
    this.batch(() => {
      const touched = this.#touched.get(key) ?? new Set<RecordKey>();
      if (entry.policy !== 'server-wins') {
        for (const rk of touched)
          if (carried === undefined || carried.has(rk)) this.#resolve(entry, rk);
      }
      const heard = this.#wait.takeHeard(key);
      // A Set: the split below asks it once per touched row, and an array made that O(t²).
      const missing = new Set(
        carried === undefined
          ? []
          : [...touched].filter((rk) => !carried.has(rk) && heard?.has(rk) !== true),
      );
      if (missing.size > 0) {
        // What the server did answer holds this write already: the twin stays on the rest only.
        const answered = [...touched].filter((rk) => !missing.has(rk));
        if (answered.length > 0) {
          const confirmed = new Set([...(entry.confirmed ?? []), ...answered]);
          this.#overlays.set(key, { ...entry, confirmed });
          this.#replay();
        }
        this.#wait.start(key, missing, () => this.drop(key));
        return;
      }
      this.#forget(key);
      this.#replay();
    });
  }

  /**
   * A `records` frame's rows, merged in the OPEN batch, named the write `digest`. When that is a
   * write this page still holds, it is settled here against the rows the frame carried — in the
   * same notification as the merge, so no holder ever sees the write's own row with its twin
   * replayed over it (a like counted twice). A digest this page never pushed, or one already
   * settled, changes nothing: the rows are server truth under whatever is still pending.
   */
  settleWrite(digest: string, carried: ReadonlySet<RecordKey>): void {
    const key = this.#names.keyOf(digest);
    if (key === undefined || !this.#overlays.has(key)) return;
    this.batch(() => {
      // The view the settle resolves a custom policy against is the overlay over the NEW truth —
      // what an HTTP answer's settle sees too, because its adopt closed a batch first.
      if (this.#syncedMoved) this.#replay();
      this.settle(key, carried);
    });
  }

  /**
   * The write's answer was unreadable (a 2xx that is not JSON): it MAY have landed. Its overlay
   * stays on screen until server truth next reaches a row it wrote — then the server's row stands.
   * Dropping it now could flash the pre-write value over a write that did land.
   */
  awaitServer(key: string): void {
    if (!this.#overlays.has(key)) return;
    this.#wait.start(key, this.#touched.get(key) ?? new Set(), () => this.drop(key));
  }

  /**
   * Runs `land` once every write IN FLIGHT NOW over a record of `types` is answered — settled,
   * dropped, or waiting for server truth — or its echo is among the `echoed` digests (a frame held
   * to land with `land`), or once the server-wait bound (`awaitMs`) passes, whichever is first. A
   * write made later does not extend it. What a catch-up read's rows wait on (#778): adopted under
   * a twin whose write the read already holds, they paint that write twice.
   */
  afterWrites(
    types: ReadonlySet<string>,
    land: () => void,
    echoed: () => Iterable<string> = () => [],
  ): HeldLanding {
    const prefixes = [...types].map((type) => `${type}:`);
    const over = (rk: RecordKey): boolean => prefixes.some((prefix) => rk.startsWith(prefix));
    const writes = [...this.#overlays.keys()].filter((key) =>
      [...(this.#touched.get(key) ?? [])].some(over),
    );
    const inFlight = (key: string): boolean => this.#overlays.has(key) && !this.#wait.awaiting(key);
    return this.#landings.hold(() => {
      const live = writes.filter(inFlight);
      if (live.length === 0) return false;
      const named = new Set<string | undefined>();
      for (const digest of echoed()) named.add(this.#names.keyOf(digest));
      return live.some((key) => !named.has(key));
    }, land);
  }

  /** Pending optimistic writes, oldest first. */
  pending(): readonly string[] {
    return [...this.#overlays.keys()];
  }

  /** A principal change: nothing of the previous one survives in memory. */
  clear(): void {
    this.batch(() => {
      for (const rk of this.#synced.keys()) this.#touch(rk);
      for (const rk of this.#view.keys()) this.#touch(rk);
      this.#synced.clear();
      this.#overlays.clear();
      this.#names.clear();
      this.#wait.clear();
      this.#view = new Map();
      this.#touched = new Map();
    });
  }

  /** Every write inside `fn` is one notification — one frame, one response, one render. */
  batch<T>(fn: () => T): T {
    if (this.#changed !== null) return fn();
    const collected = new Set<RecordKey>();
    this.#changed = collected;
    try {
      return fn();
    } finally {
      this.#trim();
      // Synced truth moved under pending writes: replay them once, at the end, over the new truth.
      if (this.#syncedMoved) {
        this.#syncedMoved = false;
        // A row put back from disk is a guess, not the server reaching it.
        this.#wait.hear(
          [...this.#overlays.keys()].map((key) => [key, this.#touched.get(key) ?? new Set()]),
          (rk) => this.#moved.has(rk) && !this.#synced.isProvisional(rk),
        );
        const answered = this.#wait.resolve((key) => this.#overlays.has(key), this.#moved);
        for (const key of answered) this.#forget(key);
        if (this.#overlays.size > 0 || answered.length > 0) this.#replay();
      }
      this.#moved.clear();
      this.#changed = null;
      if (collected.size > 0) for (const listener of this.#listeners) listener(collected);
      // A write that settled in this batch may be the last a held landing waited on.
      this.#landings.check();
    }
  }

  subscribe(listener: RecordListener): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /** Synced records held. Tests assert on it; nothing branches on a count. */
  get size(): number {
    return this.#synced.size;
  }

  #resolve(entry: OverlayEntry, rk: RecordKey): void {
    const local = this.#view.get(rk);
    const server = this.#synced.get(rk);
    // A delete on either side leaves nothing to merge: the server's answer stands.
    if (local === undefined || local === null || server === undefined) return;
    const kept = resolveConflict(entry.policy, local, server);
    if (kept === server) return;
    if (!isRow(kept)) {
      throw new RebaseConflictError({
        key: entry.key,
        entity: rk.slice(0, rk.indexOf(':')),
        reason: 'the custom merge returned something other than a row',
      });
    }
    this.#synced.set(rk, kept);
    this.#touch(rk);
  }

  #replay(): void {
    const previous = this.#view;
    const result = replayOverlays(
      [...this.#overlays.values()],
      (rk) => this.#synced.get(rk),
      (type) => this.#synced.ofType(type),
      (error) => this.#report(error),
    );
    for (const failed of result.failed) {
      this.#forget(failed);
      this.#wait.unhear(failed);
    }
    const next = new Map<RecordKey, Row | null>();
    for (const [rk, row] of result.view) {
      const before = previous.get(rk);
      // Same content keeps the same object: a replay that changed nothing re-renders nothing.
      next.set(rk, before !== undefined && sameRow(before, row) ? before : row);
      if (before === undefined || !sameRow(before, row)) this.#touch(rk);
    }
    for (const rk of previous.keys()) if (!next.has(rk)) this.#touch(rk);
    this.#view = next;
    this.#touched = result.touched;
  }

  /**
   * The one way an overlay leaves: its entry, the digest that named it and its server wait go
   * together. A wait left behind ran for its whole bound after a later settle removed the overlay.
   */
  #forget(key: string): boolean {
    this.#names.forget(key);
    this.#wait.forget(key);
    return this.#overlays.delete(key);
  }

  /** The per-type cap, at the close of each batch — never over a row a pending write touched. */
  #trim(): void {
    const evicted = this.#synced.trim(
      (type) => this.#caps.get(type) ?? this.#cap,
      (rk) => this.#view.has(rk) || [...this.#touched.values()].some((keys) => keys.has(rk)),
    );
    for (const rk of evicted) this.#touchSynced(rk);
  }

  #touchSynced(rk: RecordKey): void {
    this.#syncedMoved = true;
    this.#moved.add(rk);
    this.#touch(rk);
  }

  #touch(rk: RecordKey): void {
    if (this.#changed !== null) {
      this.#changed.add(rk);
      return;
    }
    this.batch(() => this.#changed?.add(rk));
  }
}
