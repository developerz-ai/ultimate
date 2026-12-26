// The per-subscriber pass of a definition's row policy over the shared window, and the two numbers
// it produces: rows denied, and gates that could not decide. It evaluates no policy of its own —
// `policy-gate.ts` is this package's only authz seam — it calls `LiveQueryDefinition.visible` and
// classifies what comes back, so a denial and a failure never arrive as the same event.

import type { Actor } from '@ultimat3/core';
import { RowTally } from '@ultimat3/query';
import { isPolicyDenial } from './errors';
import { type JsonObject, type JsonValue, type LiveRow, type RowPatch, sameJson } from './json';
import type { LiveQueryDefinition } from './live-contract';
import { narrowRow } from './matcher-bridge';
import { recordIn, recordOf, type WindowDiffOptions } from './window-diff';

/**
 * Who a decision is being made for. Every policy call in the live pipeline takes one, which is the
 * shape of the rule: there is no path through the gate that reads a query id and no actor.
 */
export interface Subscriber {
  readonly sid: string;
  readonly actor: Actor | null;
}

/** One row withheld from one subscriber. Carries no row payload: the ids are the whole point. */
export interface RowDenied {
  readonly qid: string;
  readonly sid: string;
  readonly actorId: string | null;
  readonly rowId: string;
}

/** Where a gate was standing when it failed. `authorize` is subscribe-time, the rest are rows. */
export type GateStage = 'authorize' | 'snapshot' | 'patch';

/**
 * One gate that raised something other than a denial. `rowId` is absent for `authorize`, which
 * decides about a subscription rather than a row, and `error` is passed through unwrapped so the
 * node logs the driver's own message instead of a summary of it.
 */
export interface GateFailed {
  readonly qid: string;
  readonly sid: string;
  readonly actorId: string | null;
  readonly stage: GateStage;
  readonly rowId?: string;
  readonly error: unknown;
}

/**
 * What the gate needs from a query entry and nothing more: the shared pre-policy window, the input
 * the rules read, and the definition that owns `visible`. `QueryEntry` satisfies it structurally,
 * so the registry passes its entry straight through and this file never learns what else is on it.
 */
export interface GateTarget {
  readonly qid: string;
  readonly input: JsonValue;
  readonly definition: LiveQueryDefinition;
  readonly rows: readonly LiveRow[];
  /** The record a row is; without it, its `id`. Two records may share one (`window-diff.ts`). */
  readonly rowKey?: WindowDiffOptions['rowKey'];
}

/**
 * The shared window, indexed ONCE per fan-out rather than searched per subscriber per patch: a
 * `rows.find` inside the subscriber loop was O(subscribers × window) — 54.6 ms against 0.7 ms at
 * 1000 subscribers over a 500-row window. `windowIndex` builds it; `filterPatches` builds its own
 * when a caller passes none.
 */
export interface WindowIndex {
  readonly byRecord: ReadonlyMap<string, LiveRow>;
  readonly position: ReadonlyMap<string, number>;
  /** The rows' records, in their order. */
  readonly records: readonly string[];
}

export function windowIndex(
  rows: readonly LiveRow[],
  rowKey: WindowDiffOptions['rowKey'] = null,
): WindowIndex {
  const records = rows.map((row) => recordOf(row, rowKey));
  const byRecord = new Map<string, LiveRow>();
  const position = new Map<string, number>();
  rows.forEach((row, at) => {
    const record = records[at] ?? row.id;
    byRecord.set(record, row);
    position.set(record, at);
  });
  return { byRecord, position, records };
}

/**
 * What a subscriber holds as a patch list is folded: the cursor's set, plus what this list has
 * inserted, minus what it has deleted — never a copy of the set per subscriber. By record, never by
 * `id`: a page that was sent one of two under one `id` holds that one.
 */
class Holding {
  readonly #base: ReadonlySet<string>;
  readonly #added = new Set<string>();
  readonly #removed = new Set<string>();

  constructor(base: ReadonlySet<string>) {
    this.#base = base;
  }

  has(record: string): boolean {
    return this.#added.has(record) || (this.#base.has(record) && !this.#removed.has(record));
  }

  fold(patch: RowPatch): void {
    const record = recordIn(patch);
    if (patch.op === 'delete') {
      this.#added.delete(record);
      this.#removed.add(record);
    } else if (patch.op === 'insert') {
      this.#removed.delete(record);
      this.#added.add(record);
    }
  }
}

export interface SubscriberGateOptions {
  /**
   * `live.rows_denied`. A row an actor's policy refuses is dropped, never sent and never turned
   * into an error — telling a client "there is a row you may not see" is itself the leak. Dropped
   * silently it is also invisible, so the drop is a metric instead.
   */
  readonly onRowDenied?: (event: RowDenied) => void;
  /**
   * `live.gate_failed`. The gate raised something that is not a decision, so this subscriber's
   * result set is unknown rather than empty. Separate from `onRowDenied` on purpose: an alert
   * fires on this one, and a dashboard that summed them would show a permission change.
   */
  readonly onGateFailed?: (event: GateFailed) => void;
}

/** What one list of patches has had the rule asked about, for one subscriber. */
interface Asked {
  readonly tally: RowTally;
  /** The whole window, once a row of the list was one the rule threw on. */
  window: boolean;
}

/** Both counters and the one call that classifies a throw. Owned per registry, never per query. */
export class SubscriberGate {
  readonly #options: SubscriberGateOptions;
  #rowsDenied = 0;
  #gateFailures = 0;

  constructor(options: SubscriberGateOptions) {
    this.#options = options;
  }

  /** Rows a subscriber's policy refused since boot. */
  get rowsDenied(): number {
    return this.#rowsDenied;
  }

  /** Gates that raised instead of deciding since boot. */
  get gateFailures(): number {
    return this.#gateFailures;
  }

  /**
   * One snapshot, filtered for one subscriber. A failure raises rather than returning the rows it
   * managed to admit: a short result set is indistinguishable from a correct one, and handing it
   * over is the read silently losing rows. So does a rule that threw on more rows than it let through,
   * as the same read does over HTTP: that is the rule, and a short snapshot would say "no others".
   */
  async filterRows(
    target: GateTarget,
    who: Subscriber,
    rows: readonly LiveRow[],
  ): Promise<LiveRow[]> {
    const out: LiveRow[] = [];
    const tally = new RowTally();
    for (const row of rows) {
      if (await this.#visible(target, who, row, 'snapshot', tally)) out.push(row);
      else this.#denied(target.qid, who, row.id);
    }
    this.#settle(target.qid, who, 'snapshot', tally);
    return out;
  }

  /**
   * Row-level authz over a patch list. A row that becomes invisible is converted to a `delete`
   * when the subscriber holds it — otherwise a revoked grant would leave a stale row on screen
   * forever.
   */
  async filterPatches(
    target: GateTarget,
    who: Subscriber,
    patches: readonly RowPatch[],
    held: ReadonlySet<string>,
    // Of the rows as they stand: outside the lane, the window may move while a rule is asked.
    index: WindowIndex = windowIndex(target.rows, target.rowKey),
  ): Promise<RowPatch[]> {
    const out: RowPatch[] = [];
    const holding = new Holding(held);
    const asked: Asked = { tally: new RowTally(), window: false };
    for (const patch of patches) {
      const holds = holding.has(recordIn(patch));
      const allowed = await this.#decide(target, who, patch, holds, index, asked);
      if (allowed === null) continue;
      const placed = rebase(allowed, holding, index);
      holding.fold(placed);
      out.push(placed);
    }
    return out;
  }

  /** One patch, one decision. `holds` is whether this subscriber already has the row on screen. */
  async patch(
    target: GateTarget,
    who: Subscriber,
    patch: RowPatch,
    holds: boolean,
  ): Promise<RowPatch | null> {
    const asked: Asked = { tally: new RowTally(), window: false };
    const index = windowIndex(target.rows, target.rowKey);
    return await this.#decide(target, who, patch, holds, index, asked);
  }

  async #decide(
    target: GateTarget,
    who: Subscriber,
    patch: RowPatch,
    holds: boolean,
    index: WindowIndex,
    asked: Asked,
  ): Promise<RowPatch | null> {
    // A delete carries no row, so there is nothing to put in front of the rule — `holds` IS the
    // decision, the same one the two branches below take for a row a rule has just refused.
    // Returned unconditionally it was a leak with no upper bound: the shared window is pre-policy,
    // so every subscriber learned the id and the instant of every OTHER tenant's row as it was
    // deleted, on a query whose `visible` rule had never let them see one of them.
    //
    // `holds` comes from `subscription.cursor.ids`, truncated at `CURSOR_ID_LIMIT` — so on a window
    // wider than 512 rows a legitimate delete past position 512 is dropped and that row stays on
    // screen until the subscriber re-snapshots. That is the trade the denied-update branch below
    // already makes, and it is the right way round: a stale row is a bug, a row id leaked to
    // another tenant is a breach.
    if (patch.op === 'delete' || patch.row === null) {
      if (holds) return patch;
      // Counted, or a withheld delete is invisible in exactly the way `onRowDenied` exists to
      // stop — and the rate of it is how an operator sees a window shared across tenants at all.
      this.#denied(target.qid, who, patch.id);
      return null;
    }
    const full = index.byRecord.get(recordIn(patch));
    // No whole row means no decision to take. An update patch carries the changed columns only, so
    // a rule reading `row.ownerId` on one reads `undefined` and answers as if the row had said so —
    // fail-closed for `=== actor.id`, and a leak for every `!row.private`. It is not a gate that
    // failed either: the shared window *is* the result set, so a row it does not hold is a row this
    // subscriber is not entitled to keep, and one that holds it is told so.
    if (full === undefined) return holds ? withdrawn(patch) : null;
    const row = isAsHeld(full, patch.row) ? full : { ...full, ...patch.row, id: patch.id };
    const { failed } = asked.tally;
    if (await this.#visible(target, who, row, 'patch', asked.tally)) {
      // An update carries the changed columns only. A subscriber who was never sent this row —
      // denied at its snapshot, admitted by this change — would fold them onto nothing, and its
      // cursor would never record the id, so the row's later delete was withheld from it. It gets
      // the whole row as an insert, which is also what makes `Holding` and `advance` count it.
      if (patch.op === 'update' && !holds) {
        return { ...patch, op: 'insert', row: narrowRow(row, new Set(Object.keys(full))) };
      }
      return patch;
    }
    // The rule threw on the row. If it lets as many others through as it throws on, it is this row,
    // which leaves the screen as it leaves the list over HTTP. If not, the screen stays and is marked.
    if (asked.tally.failed > failed) await this.#askWindow(target, who, asked);
    this.#denied(target.qid, who, patch.id);
    return holds ? withdrawn(patch) : null;
  }

  /**
   * The window's rows, all of them, as the list asks over HTTP. Raises when it is the rule. Once for a
   * list of patches: the answer is about the window, whichever row it was found out by.
   */
  async #askWindow(target: GateTarget, who: Subscriber, asked: Asked): Promise<void> {
    if (asked.window) return;
    asked.window = true;
    const tally = new RowTally();
    for (const row of target.rows) await this.#visible(target, who, row, 'patch', tally);
    this.#settle(target.qid, who, 'patch', tally);
  }

  /** A rule that threw on more rows than it let through is a gate that failed. */
  #settle(qid: string, who: Subscriber, stage: GateStage, { undecided }: RowTally): void {
    if (undecided === undefined) return;
    this.#failed(qid, who, stage, undefined, undecided.error);
    throw undecided.error;
  }

  /**
   * `authorize` failed for a subscription that is being re-decided. Counted and reported here so
   * every gate failure in the pipeline goes through one counter, whatever the caller then does
   * with the subscription.
   */
  failedAuthorize(qid: string, who: Subscriber, error: unknown): void {
    this.#failed(qid, who, 'authorize', undefined, error);
  }

  /** The definition's own predicate. A denial answers `false`; anything else is counted and raised. */
  async #visible(
    target: GateTarget,
    who: Subscriber,
    row: LiveRow,
    stage: GateStage,
    tally: RowTally,
  ): Promise<boolean> {
    try {
      // `tally` is `talliedRowGate`'s to write; a definition of an app's own never sees it.
      const asked = { actor: who.actor, row, input: target.input, tally };
      return await target.definition.visible(asked);
    } catch (error) {
      if (isPolicyDenial(error)) return false;
      this.#failed(target.qid, who, stage, row.id, error);
      throw error;
    }
  }

  /** `live.rows_denied`. Counted here and nowhere else, so every drop is one increment. */
  #denied(qid: string, who: Subscriber, rowId: string): void {
    this.#rowsDenied += 1;
    this.#options.onRowDenied?.({ qid, sid: who.sid, actorId: actorIdOf(who), rowId });
  }

  /** `live.gate_failed`. Same rule: one place counts, so the number and the events agree. */
  #failed(
    qid: string,
    who: Subscriber,
    stage: GateStage,
    rowId: string | undefined,
    error: unknown,
  ): void {
    this.#gateFailures += 1;
    this.#options.onGateFailed?.({
      qid,
      sid: who.sid,
      actorId: actorIdOf(who),
      stage,
      ...(rowId === undefined ? {} : { rowId }),
      error,
    });
  }
}

/** Whether the window's row holds what the patch says: then the rule is asked about that very row. */
const isAsHeld = (held: LiveRow, said: JsonObject): boolean =>
  held === said || Object.keys(said).every((column) => sameJson(held[column], said[column]));

const actorIdOf = (who: Subscriber): string | null => (who.actor === null ? null : who.actor.id);

/**
 * The patch as this subscriber must read it. `index` was a position in the SHARED, pre-policy
 * window, and forwarded unchanged it placed the row out of order for anyone who sees fewer rows —
 * and its size told them how many rows they may not see sit ahead of it. Re-based on the rows ahead
 * of it that this subscriber holds; dropped from a delete, which the client applies by id. Bounded
 * by `CURSOR_ID_LIMIT` like `holds` is: a held row past it is not counted.
 */
function rebase(patch: RowPatch, holding: Holding, { position, records }: WindowIndex): RowPatch {
  if (patch.index === undefined) return patch;
  const { index: _shared, ...rest } = patch;
  if (patch.op === 'delete' || patch.row === null) return rest;
  const own = recordIn(patch);
  const at = position.get(own) ?? patch.index;
  let local = 0;
  for (let i = 0; i < at && i < records.length; i += 1) {
    const record = records[i];
    if (record !== undefined && record !== own && holding.has(record)) local += 1;
  }
  return { ...rest, index: local };
}

/**
 * The one frame a subscriber gets for a row it may no longer keep, whether a rule refused it or the
 * window stopped holding it. Written once so the two paths cannot answer differently: a client left
 * holding the row instead renders a revoked grant until something else reconnects it. With its key,
 * where it has one: a page holds the row under that.
 */
const withdrawn = ({ id, key, lsn }: RowPatch): RowPatch => ({
  op: 'delete',
  id,
  row: null,
  lsn,
  ...(key === undefined ? {} : { key }),
});
