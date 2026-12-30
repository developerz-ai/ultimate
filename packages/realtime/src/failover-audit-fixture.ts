// A table whose every commit is known, and what a page was told of it, checked frame by frame. Shared
// by the failover over a real bus (`multi-node.live.test.ts`) and the one in memory that tries every
// moment (`failover-resume.test.ts`), so both call the same thing lost and the same thing told twice.

import { applyPatches } from './apply-patches';
import { type ChangeEvent, formatLsn } from './changefeed';
import type { JsonObject, LiveRow } from './json';
import type { LiveQueryDefinition } from './live-contract';
import { patchFromChange } from './matcher-bridge';
import type { Frame } from './sync-protocol';

const byId = (rows: Iterable<LiveRow>): LiveRow[] =>
  [...rows].sort((a, b) => a.id.localeCompare(b.id));

/** The database: rows and the position of the last commit, read together like a snapshot is. */
export class Table {
  readonly name: string;
  readonly rows = new Map<string, LiveRow>();
  position = 0;
  /** The rows after each commit, by its position. */
  readonly #at: (readonly LiveRow[])[] = [[]];

  constructor(name: string) {
    this.name = name;
  }

  /** One committed write, as the WAL decodes it. */
  commit(op: 'insert' | 'update' | 'delete', id: string, fields: JsonObject = {}): ChangeEvent {
    this.position += 1;
    const before = this.rows.get(id) ?? null;
    const after = op === 'delete' ? null : { ...(before ?? {}), id, ...fields };
    if (after === null) this.rows.delete(id);
    else this.rows.set(id, after);
    this.#at.push(byId(this.rows.values()));
    return {
      table: this.name,
      op,
      before,
      after,
      lsn: formatLsn(this.position),
      txid: String(this.position),
      orgId: null,
      at: 0,
      write: null,
    };
  }

  /** The `n`th write of a busy table: seven rows that come, change and go in turn. */
  write(n: number, id = `r${n % 7}`): ChangeEvent {
    const op = this.rows.has(id) ? (n % 3 === 0 ? 'delete' : 'update') : 'insert';
    return this.commit(op, id, op === 'delete' ? {} : { n });
  }

  /** What a reader held once `position` was committed, by id. */
  at(position: number): readonly LiveRow[] | undefined {
    return this.#at[position];
  }
}

/** The live query every node registers: the whole table, matched row by row. */
export function feedQuery(table: Table, name: string): LiveQueryDefinition {
  return {
    name,
    entities: [table.name],
    snapshot: async () => ({ rows: byId(table.rows.values()), lsn: formatLsn(table.position) }),
    visible: () => true,
    matcher: () => ({
      entities: [table.name],
      match: (change) => {
        const patch = patchFromChange(change);
        return { patches: patch === null ? [] : [patch], refill: false };
      },
    }),
  };
}

/** A frame between a page and a node, with the dial it went over: 1 is the page's first socket. */
export interface Carried {
  readonly dial: number;
  readonly frame: Frame;
}

export interface Audit {
  /** Each frame with rows, as `<dial> <kind> <position>`: where it left the page, not its patches. */
  readonly told: readonly string[];
  /** What the page had already been told when it came: a change delivered twice, or history replayed. */
  readonly again: readonly string[];
  /** The positions a frame claimed and did not bring the page to: a change lost, or a row too many. */
  readonly wrong: readonly string[];
}

/** A position as the commit it is of (`formatLsn` is hex), so a failure reads as the writes did. */
export const commitOf = (lsn: string): number => Number.parseInt(lsn, 16);

/**
 * Where a page stands is the FRAME's position, never a patch's. A page that was away is told what
 * became of each row in one frame, in the order of the rows (`netPatches`): the position of a patch in
 * it is that of its row's last change. So those positions do not ascend, a row that left and came back
 * has one of them twice, and there are fewer patches than commits. What holds for each of them is that
 * it lies in the step the frame makes: after all the page had, and no later than the frame says. And it
 * is there once: a commit makes a row go, come or change, and only gone and come are both of one.
 */
export function audit(frames: readonly Carried[], table: Table): Audit {
  const told: string[] = [];
  const again: string[] = [];
  const wrong: string[] = [];
  let held = '';
  let rows: readonly LiveRow[] = [];
  for (const { dial, frame } of frames) {
    if (frame.type !== 'snapshot' && frame.type !== 'patch') continue;
    const lsn = frame.type === 'snapshot' ? frame.cursor.lsn : frame.lsn;
    const name = `${String(dial)} ${frame.type} ${String(commitOf(lsn))}`;
    told.push(name);
    // At the page's own position a frame may stand: the rows whole again, or word that it missed none.
    // Before it, never.
    if (lsn < held) again.push(name);
    if (frame.type === 'snapshot') rows = frame.rows;
    else {
      const said = new Set<string>();
      for (const patch of frame.patches) {
        const what = `${patch.op === 'delete' ? 'gone' : 'here'} ${patch.id} ${patch.lsn}`;
        const first = !said.has(what);
        said.add(what);
        if (first && patch.lsn > held && patch.lsn <= lsn) continue;
        again.push(`${name}: ${patch.op} ${patch.id} of ${String(commitOf(patch.lsn))}`);
      }
      rows = applyPatches(rows, frame.patches);
    }
    held = lsn;
    if (!Bun.deepEquals(byId(rows), table.at(commitOf(lsn)))) wrong.push(name);
  }
  return { told, again, wrong };
}

/** `<dial> patch <n>` for each commit in a row: a page that is there for them is told each by itself. */
export const eachOf = (dial: number, from: number, to: number): string[] =>
  Array.from({ length: to - from + 1 }, (_, at) => `${String(dial)} patch ${String(from + at)}`);

/** The commit each subscribe asked to go on from, `null` where it named none. */
export const askedFrom = (sent: readonly Carried[]): (number | null)[] =>
  sent.flatMap(({ frame }) => {
    if (frame.type !== 'subscribe' || frame.op !== 'add' || frame.target.kind !== 'query')
      return [];
    const { cursor } = frame.target;
    return [cursor === null ? null : commitOf(cursor.lsn)];
  });
