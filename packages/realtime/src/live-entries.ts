// The registry's windows: born under the node's ceiling, indexed by the relations each one reads,
// dropped with their retained patches. One owner for all three, so an entry added or forgotten can
// never be in the table and missing from the index (or the reverse), and a change reaches only the
// windows that read its table, never every window on the node.

import { finiteOption } from '@ultimat3/core';
import { SubscriptionLimitError } from './errors';
import type { JsonValue } from './json';
import type { LiveQueryDefinition, PreparedWindow } from './live-contract';
import { DEFAULT_MAX_ENTRIES, type LiveQueryRegistryOptions } from './live-query-options';
import { type QueryEntry, queryEntry, watchStale } from './query-window';
import type { ReadPlaces } from './read-places';
import { adoptWindow, stateOf, WindowVersions } from './window-version';

/** What the entry table reads off the registry's options. */
export type LiveEntriesOptions = Pick<
  LiveQueryRegistryOptions,
  'source' | 'maxEntries' | 'readDeadlineMs' | 'schedule' | 'clock'
> & {
  readonly places?: ReadPlaces | undefined;
  /** Told of every window that turns stale: a page on it is behind until it is read. */
  readonly owe?: ((entry: QueryEntry) => void) | undefined;
};

export class LiveEntries {
  readonly #byQid = new Map<string, QueryEntry>();
  /** `shape.entities` → the entries reading it. A shape is fixed at birth, so this never moves. */
  readonly #byTable = new Map<string, Set<QueryEntry>>();
  /** The entries whose `stale` is set, kept as it moves (`watchStale`) — what `targets` adds. */
  readonly #owing = new Set<QueryEntry>();
  /** Entries `queryEntry` did not build: no accessor reports them, so `targets` reads each one. */
  readonly #unwatched = new Set<QueryEntry>();
  readonly #onStale = (entry: QueryEntry, stale: boolean): void => {
    if (!stale) {
      this.#owing.delete(entry);
      return;
    }
    this.#owing.add(entry);
    this.#options.owe?.(entry);
  };
  readonly #options: LiveEntriesOptions;
  readonly #versions: WindowVersions;
  readonly #maxEntries: number;

  constructor(options: LiveEntriesOptions) {
    this.#options = options;
    this.#versions = new WindowVersions(options.clock);
    this.#maxEntries = finiteOption(
      'the live-query registry',
      'maxEntries',
      options.maxEntries ?? DEFAULT_MAX_ENTRIES,
    );
  }

  /**
   * The entry for `qid`, born now if none holds it — from `prepare`'s answer when there is one,
   * never a second lookup by input (`QueryEntry`'s `prepared`).
   */
  seat(
    qid: string,
    definition: LiveQueryDefinition,
    input: JsonValue,
    tenant: string | null,
    prepared: PreparedWindow | undefined,
  ): QueryEntry {
    const existing = this.#byQid.get(qid);
    if (existing) return existing;
    // The node-wide ceiling, refused where the entry would be born. `qid` derives from
    // client-chosen input, so one socket varying it mints a matcher, a row window and a
    // `WindowLock` per value, and every change then fans out over all of them.
    if (this.#byQid.size >= this.#maxEntries) {
      throw new SubscriptionLimitError({
        scope: 'node',
        id: definition.name,
        limit: this.#maxEntries,
        knob: 'maxEntries',
      });
    }
    const matcher = prepared?.matcher ?? definition.matcher(input);
    const created = queryEntry(qid, definition, input, matcher, {
      readDeadlineMs: this.#options.readDeadlineMs,
      schedule: this.#options.schedule,
      tenant,
      prepared,
    });
    adoptWindow(created, this.#versions, this.#options.places);
    this.add(created);
    return created;
  }

  /**
   * An entry nothing is holding, gone with its retained patches: its last subscriber left, or the
   * only one never arrived. Five cold failures against `maxEntries: 5` used to refuse every later
   * subscribe on the node with `X_SUBSCRIPTION_LIMIT`, forever, after the database recovered.
   */
  dropIfUnheld(qid: string, entry: QueryEntry): void {
    // Identity, never presence: an entry this subscribe did not create may already have been
    // dropped and re-created under the same qid.
    if (this.#byQid.get(qid) !== entry) return;
    if (entry.subscribers.size !== 0) return;
    // One on its way owns the entry's fate: dropped here, that subscriber would be seated on a window
    // no change is ever fanned out to.
    if (stateOf(entry).arriving !== 0) return;
    this.delete(qid);
    // Its ring sat at full capacity until the LRU happened to evict it, when nobody said so.
    this.#options.source.forget?.(qid);
  }

  get size(): number {
    return this.#byQid.size;
  }

  get(qid: string): QueryEntry | undefined {
    return this.#byQid.get(qid);
  }

  values(): IterableIterator<QueryEntry> {
    return this.#byQid.values();
  }

  add(entry: QueryEntry): void {
    this.delete(entry.qid);
    this.#byQid.set(entry.qid, entry);
    for (const table of entry.shape.entities) {
      let readers = this.#byTable.get(table);
      if (readers === undefined) {
        readers = new Set();
        this.#byTable.set(table, readers);
      }
      readers.add(entry);
    }
    if (!watchStale(entry, this.#onStale)) this.#unwatched.add(entry);
    else if (entry.stale) this.#owing.add(entry);
  }

  delete(qid: string): void {
    const entry = this.#byQid.get(qid);
    if (entry === undefined) return;
    this.#byQid.delete(qid);
    watchStale(entry, null, this.#onStale);
    this.#owing.delete(entry);
    this.#unwatched.delete(entry);
    for (const table of entry.shape.entities) {
      const readers = this.#byTable.get(table);
      if (readers === undefined) continue;
      readers.delete(entry);
      // An emptied bucket goes too: a client-chosen table name must not outlive its windows.
      if (readers.size === 0) this.#byTable.delete(table);
    }
  }

  /** The windows that read `table`, or all of them — `invalidate(entity)`'s set, and a change's first. */
  readersOf(table: string | undefined): ReadonlySet<QueryEntry> {
    if (table === undefined) return new Set(this.#byQid.values());
    return this.#byTable.get(table) ?? EMPTY;
  }

  /**
   * Every window one change is work for: its table's readers, plus every `stale` one whatever it
   * reads — the next change to reach it repairs it. A window no read has landed in yet is work
   * only as a reader (`live-fanout.ts` stales it so its in-flight read is followed by a fresh
   * one): a change to a table it does not read is no hole in that read. `stale` is a boolean per
   * entry, read without a lane; the expensive part — a lane entered, a closure queued, a fanout
   * awaited — is paid by these entries only.
   * Measured: 10k windows on other tables, 34.6 ms → 0.23 ms per change (29 → 4,430/s). The stale
   * ones are a set kept as `stale` moves, never a walk of the table: the walk was ~0.86 ms a change
   * at 50k entries with none of them stale (`scripts/bench/live-entries-targets.bench.ts`).
   */
  targets(table: string): QueryEntry[] {
    const readers = this.readersOf(table);
    const out = [...readers];
    for (const entry of this.#owing) if (!readers.has(entry)) out.push(entry);
    for (const entry of this.#unwatched) {
      if (entry.stale && !readers.has(entry)) out.push(entry);
    }
    return out;
  }
}

const EMPTY: ReadonlySet<QueryEntry> = new Set();
