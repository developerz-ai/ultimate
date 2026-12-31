// The promise of `replicator-tail.ts`, over histories nobody would think to write down: a change
// committed while the slot exists reaches a sync node, or that node re-reads everything. Commits, runs
// that stop, crash, lose their stream or are deployed with another list of tables, and a bus that drops
// what it is given, in every order a seed makes of them. The replicator and the detector are the real
// ones; the database behind the feed is a log and a slot, which is all of it that matters here.

import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { logger } from '@ultimat3/core';
import { memoryAdvisoryLock } from './advisory-lock';
import type { ChangeFeed, ChangeFeedStartOptions } from './changefeed';
import { ManualScheduler } from './client-harness-fixture';
import { InProcessTransport, type Transport } from './fanout';
import { changeLsn, commitPositionOf, laterLsn } from './pg-replication-position';
import { parseResync } from './replication-resync';
import { CHANGE_SUBJECT_ALL, changeFeedReplicator, type Replicator } from './replicator';
import { parseEnvelope, SeqGapDetector } from './replicator-envelope';
import { parseHandover } from './replicator-handover';
import { turns } from './replicator-rig-fixture';
import { parseTail } from './replicator-tail';

const NOTES = 'silence_notes';
const POSTS = 'silence_posts';

let quiet: { mockRestore(): void }[] = [];
beforeEach(() => {
  quiet = [
    spyOn(logger, 'info').mockImplementation(() => undefined),
    spyOn(logger, 'warn').mockImplementation(() => undefined),
    spyOn(logger, 'error').mockImplementation(() => undefined),
  ];
});
afterEach(() => {
  for (const spy of quiet) spy.mockRestore();
});

const higher = (a: bigint, b: bigint): bigint => (a >= b ? a : b);

interface Transaction {
  readonly at: bigint;
  readonly rows: readonly { readonly table: string; readonly id: string }[];
}

/** What a replicator reads of a database: the log of what was committed, and how far its slot is. */
class Database {
  readonly log: Transaction[] = [];
  position = 0x100n;
  confirmed = 0n;
  #rows = 0;

  commit(tables: readonly string[]): void {
    this.position += 0x20n;
    const rows = tables.map((table) => ({ table, id: `r${String(++this.#rows)}` }));
    this.log.push({ at: this.position, rows });
    this.position += 0x10n;
  }
  ids(): string[] {
    return this.log.flatMap(({ rows }) => rows.map(({ id }) => id));
  }
}

/** A slot's stream as `pg-replication.ts` reads one, a row at a time and only when it is told to. */
class SlotFeed implements ChangeFeed {
  readonly source = 'model';
  readonly tables: readonly string[];
  readonly #db: Database;
  #run: { options: ChangeFeedStartOptions; confirmed: bigint; at: number; row: number } | null =
    null;
  #resumed: string | null = null;
  #confirmed = 0n;
  #last: string | null = null;

  constructor(db: Database, tables: readonly string[]) {
    this.#db = db;
    this.tables = tables;
  }

  async start(options: ChangeFeedStartOptions): Promise<void> {
    const slot = this.#db.confirmed;
    const asked = options.from === undefined ? slot : commitPositionOf(options.from);
    const confirmed = higher(asked, slot);
    const first = this.#db.log.findIndex(({ at }) => at >= confirmed);
    this.#run = { options, confirmed, at: first < 0 ? this.#db.log.length : first, row: 0 };
    this.#confirmed = confirmed;
    this.#resumed = laterLsn(options.from ?? null, changeLsn(slot, 0));
    if (this.#resumed !== null) options.onResume?.(this.#resumed);
  }
  async stop(): Promise<void> {
    this.#confirm();
    this.#run = null;
  }
  abandon(): void {
    this.#run = null;
  }
  lastLsn(): string | null {
    return this.#last;
  }
  position(): string | null {
    return laterLsn(laterLsn(this.#resumed, changeLsn(this.#confirmed, 0)), this.#last);
  }

  /** The next message: a row, or the commit behind the last of a transaction. `false`: none left. */
  async step(): Promise<boolean> {
    const run = this.#run;
    const transaction = run === null ? undefined : this.#db.log[run.at];
    if (run === null || transaction === undefined) return false;
    const row = transaction.rows[run.row];
    if (row === undefined) {
      run.at += 1;
      run.row = 0;
      run.confirmed = this.#confirmed = transaction.at + 8n;
      return true;
    }
    run.row += 1;
    const lsn = changeLsn(transaction.at, run.row);
    const { from } = run.options;
    if (!this.tables.includes(row.table) || (from !== undefined && lsn <= from)) return true;
    const after = { id: row.id };
    const about = { table: row.table, op: 'insert', before: null, after, orgId: null } as const;
    await run.options.onChange({ ...about, lsn, txid: '1', at: 0, write: null });
    this.#last = lsn;
    return true;
  }
  /** One status interval. With all of it read, a keepalive says how far the server is. */
  tick(keepalive: boolean): void {
    const run = this.#run;
    if (run === null) return;
    if (keepalive && run.at === this.#db.log.length) this.#confirmed = this.#db.position;
    this.#confirm();
    run.options.onConfirm?.();
  }
  /** The walsender ends the stream. */
  end(): void {
    const run = this.#run;
    this.#run = null;
    run?.options.onEnd?.('the walsender ended the copy stream');
  }
  #confirm(): void {
    if (this.#run !== null && this.#confirmed > this.#db.confirmed) {
      this.#db.confirmed = this.#confirmed;
    }
  }
}

/** A sync node as far as the change bus goes: the rows its pages show, and what makes it re-read. */
async function syncNode(bus: Transport, db: Database) {
  const gaps = new SeqGapDetector();
  const shown = new Set<string>();
  const reread = (gap: boolean): void => {
    if (gap) for (const id of db.ids()) shown.add(id);
  };
  await bus.subscribe(CHANGE_SUBJECT_ALL, (payload) => {
    const resync = parseResync(payload);
    if (resync !== null) {
      gaps.restart(resync.producer);
      return reread(true);
    }
    const handover = parseHandover(payload);
    if (handover !== null) return reread(gaps.handOver(handover));
    const tail = parseTail(payload);
    if (tail !== null) return reread(gaps.heard(tail));
    const envelope = parseEnvelope(payload);
    if (envelope === null) return;
    reread(gaps.observe(envelope));
    shown.add(String(envelope.change.after?.id));
  });
  return shown;
}

/** One replicator process, on a connection to the bus that the test cuts. */
function replicatorProcess(db: Database, bus: Transport, tables: readonly string[]) {
  const feed = new SlotFeed(db, tables);
  const timers = new ManualScheduler();
  const reconnected = new Set<() => void>();
  let link: 'up' | 'cut' | 'dead' = 'up';
  const transport: Transport = {
    name: 'link',
    shared: bus.shared,
    // Cut, the client still answers that it was sent: core NATS has no other word for it.
    publish: (subject, payload) =>
      link === 'up' ? bus.publish(subject, payload) : Promise.resolve(),
    subscribe: (subject, handler) => bus.subscribe(subject, handler),
    onReconnect: (listener) => {
      reconnected.add(listener);
      return () => void reconnected.delete(listener);
    },
    close: () => Promise.resolve(),
  };
  const lock = memoryAdvisoryLock(`x:replicator:silence-${crypto.randomUUID()}`);
  const replicator: Replicator = changeFeedReplicator({
    feed,
    transport,
    lock,
    schedule: timers.schedule,
    rng: () => 0.5,
  });
  return {
    feed,
    replicator,
    cut: () => {
      link = 'cut';
    },
    restore: () => {
      link = 'up';
      for (const listener of [...reconnected]) listener();
    },
    kill: () => {
      link = 'dead';
      feed.abandon();
    },
    lose: async () => {
      feed.end();
      await turns(60);
      if (timers.pending !== null) timers.fire();
    },
  };
}

/** `mulberry32`: the same histories on every run, and a seed to name the one that failed. */
const random = (seed: number) => {
  let state = seed;
  return (): number => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
};

/** One history, and then what the promise allows for: the bus back, a run up, one status interval. */
async function missedInSilence(seed: number, deploys: 'the same tables' | 'another list') {
  const next = random(seed);
  const [bus, db] = [new InProcessTransport(), new Database()];
  const shown = await syncNode(bus, db);
  const all = [POSTS, NOTES];
  let tables = deploys === 'another list' ? [POSTS] : all;
  let running: ReturnType<typeof replicatorProcess> | undefined;
  const start = async (): Promise<void> => {
    if (running !== undefined) return;
    running = replicatorProcess(db, bus, tables);
    await running.replicator.start();
  };
  const read = async (): Promise<void> => {
    while (await running?.feed.step()) await turns(20);
  };
  const steps: readonly (() => unknown)[] = [
    () => db.commit(all.filter(() => next() < 0.7)),
    () => db.commit([next() < 0.5 ? POSTS : NOTES, POSTS]),
    () => running?.feed.step(),
    () => running?.feed.step(),
    read,
    () => running?.feed.tick(next() < 0.5),
    () => running?.feed.tick(true),
    () => running?.cut(),
    () => running?.restore(),
    () => running?.lose(),
    async () => {
      await running?.replicator.stop();
      running = undefined;
    },
    () => {
      running?.kill();
      running = undefined;
    },
    async () => {
      if (running === undefined && deploys === 'another list') {
        tables = next() < 0.5 ? [POSTS] : all;
      }
      await start();
    },
    start,
  ];
  await start();
  for (let step = 0; step < 40; step += 1) {
    await steps[Math.floor(next() * steps.length)]?.();
    await turns(30);
  }
  running?.restore();
  if (tables.length < all.length) {
    await running?.replicator.stop();
    running = undefined;
    tables = all;
  }
  await start();
  await read();
  running?.feed.tick(true);
  await turns(60);
  return db.ids().filter((id) => !shown.has(id));
}

test.each(['the same tables', 'another list'] as const)(
  'no change is missed in silence, whatever happens to the runs, each deployed with %s',
  async (deploys) => {
    for (let seed = 1; seed <= 400; seed += 1) {
      expect(await missedInSilence(seed, deploys), `seed ${String(seed)}`).toEqual([]);
    }
  },
);
