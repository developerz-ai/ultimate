// A live window's rows are what its read returns: a `sql` that masks, shortens, computes or leaves a
// column out of some rows says the same on the socket as over HTTP, on every change, and a change
// that has to be read is answered with patches of what moved.

import { beforeEach, describe, expect, test } from 'bun:test';
import { ctxOf, userActor, WRITE_DIGEST_LENGTH } from '@ultimat3/core';
import { from, type QueryPolicy, query, resetQueries, runQuery, t } from '@ultimat3/query';
import { registerQuery } from '@ultimat3/query/loader';
import { applyPatches } from './apply-patches';
import { RingChangeBuffer } from './change-buffer';
import { type ChangeEvent, formatLsn } from './changefeed';
import type { LiveCursor } from './cursor';
import type { JsonObject, LiveRow } from './json';
import { liveQueryDefinition } from './live-definition';
import { LiveQueryRegistry } from './live-query';
import { SyncSocket, type WsLike } from './socket';
import { decode, type Frame } from './sync-protocol';
import type { Scheduler } from './thundering-herd';
import { turns } from './turns-fixture';

interface Note extends LiveRow {
  readonly rank: number;
  readonly nick: string;
  readonly body: string;
  readonly hidden: boolean;
}

const note = (id: string, more: Partial<Note> = {}): Note => ({
  id,
  rank: 0,
  nick: `raw-nick-${id}`,
  body: `raw-body-${id}`,
  hidden: false,
  ...more,
});

/** The table: a change is written here first, as the database is before its feed says so. */
let table: Note[] = [];
let position = 1;
let reads = 0;
/** Awaited by every read before it looks at the table, so a test can hold one open. */
let turnstile: Promise<void> = Promise.resolve();
/** The rows of the newest read: what a frame made of it carries, and nothing else. */
let returned: Record<string, unknown>[] = [];

const everyone: QueryPolicy = {
  kind: 'allow',
  label: 'note:read',
  permissions: [],
  children: [],
  run: () => ({ allowed: true }),
};

type View = (row: Note) => { readonly id: string };
const VIEWS: Readonly<Record<string, View>> = {
  'the stored row': (row) => ({ ...row }),
  'a mask': (row) => ({ ...row, nick: '***' }),
  'a shortened column': (row) => ({ ...row, body: row.body.slice(0, 4) }),
  'a mask on some rows': (row) => (row.hidden ? { ...row, nick: '***', body: '' } : { ...row }),
  'a column left out of some rows': ({ nick, ...row }) => (row.hidden ? row : { ...row, nick }),
  'a computed column': ({ nick, body, ...row }) => ({ ...row, title: `${nick.length}:${body}` }),
  'a column named as another is stored': ({ nick, ...row }) => ({ ...row, body: nick }),
};

const declare = (view: View, limit = 50) =>
  registerQuery(
    'notes',
    query({
      input: t.object({ room: t.string }),
      policy: everyone,
      live: true,
      sql: () =>
        from('notes', async () => {
          reads += 1;
          await turnstile;
          const rows = [...table]
            .sort((a, b) => a.rank - b.rank || (a.id < b.id ? -1 : 1))
            .slice(0, limit)
            .map(view);
          returned = rows.map((row) => ({ ...row }));
          return rows;
        })
          .orderBy('rank')
          .limit(limit),
    }),
  );

class FakeWs implements WsLike {
  readonly frames: Frame[] = [];
  send(data: string): number {
    this.frames.push(decode(data));
    return data.length;
  }
  close(): void {}
  subscribe(): void {}
  unsubscribe(): void {}
  getBufferedAmount(): number {
    return 0;
  }
}

/** One open page: the rows it shows, folded from its frames as the client folds them. */
class Page {
  rows: readonly LiveRow[] = [];
  readonly #ws = new FakeWs();
  #seen = 0;
  cursor: LiveCursor | undefined;
  constructor(
    readonly registry: LiveQueryRegistry,
    readonly id: string,
  ) {}
  async open(cursor?: LiveCursor): Promise<Frame> {
    const socket = new SyncSocket({
      ws: this.#ws,
      id: `s-${this.id}-${String(position)}`,
      clientBuildId: 'b',
      serverBuildId: 'b',
      actor: userActor({ id: this.id }),
    });
    const { frame, subscription } = await this.registry.subscribe({
      socket,
      name: 'notes',
      input: { room: 'r' },
      sid: this.id,
      ...(cursor === undefined ? {} : { cursor }),
    });
    this.cursor = subscription.cursor;
    this.#fold(decode(JSON.stringify(frame)));
    return frame;
  }
  get frames(): readonly Frame[] {
    return this.#ws.frames;
  }
  /** What arrived since the last call, folded. */
  take(): readonly Frame[] {
    const fresh = this.#ws.frames.slice(this.#seen);
    this.#seen = this.#ws.frames.length;
    for (const frame of fresh) this.#fold(frame);
    return fresh;
  }
  #fold(frame: Frame): void {
    if (frame.type === 'snapshot') this.rows = frame.rows;
    if (frame.type === 'patch') this.rows = applyPatches(this.rows, frame.patches);
  }
}

/** `positioned`: whether the node says where its reads sit in the change stream, as `x` boots it. */
const nodeOf = (
  view: View,
  options: { positioned?: boolean; limit?: number; schedule?: Scheduler } = {},
) => {
  const target = declare(view, options.limit);
  const { schedule } = options;
  const source = new RingChangeBuffer();
  const registry = new LiveQueryRegistry({ source, ...(schedule ? { schedule } : {}) });
  registry.register(
    liveQueryDefinition(target, {
      ctx: ctxOf({ role: 'sync', buildId: 'b' }),
      ...(options.positioned === false ? {} : { lsn: () => registry.lastLsn }),
    }),
  );
  const http = async (): Promise<readonly LiveRow[]> =>
    JSON.parse(
      JSON.stringify(await runQuery(target, { room: 'r' }, { actor: userActor({ id: 'alice' }) })),
    );
  return { registry, http };
};

const write = (
  op: 'insert' | 'update' | 'delete' | 'truncate',
  row: Note | null,
  digest: string | null = null,
): ChangeEvent => {
  position += 1;
  const before = table.find((held) => held.id === row?.id) ?? null;
  if (op === 'truncate') table = [];
  else table = table.filter((held) => held.id !== row?.id);
  if (row !== null && op !== 'delete') table.push(row);
  return {
    table: 'notes',
    op,
    before,
    after: op === 'delete' || op === 'truncate' ? null : row,
    lsn: formatLsn(position),
    txid: String(position),
    orgId: null,
    at: 1_000,
    write: digest,
  };
};

const patchesOf = (frames: readonly Frame[]) =>
  frames.flatMap((frame) => (frame.type === 'patch' ? frame.patches : []));
const snapshotsOf = (frames: readonly Frame[]) => frames.filter((f) => f.type === 'snapshot');
const digest = (letter: string): string => letter.repeat(WRITE_DIGEST_LENGTH);

/** Every row in `frames` whose columns no one row that a read returned holds, all of them. */
const unread = (frames: readonly Frame[]): readonly string[] => {
  const rows = frames.flatMap((frame): readonly JsonObject[] =>
    frame.type === 'snapshot'
      ? frame.rows
      : patchesOf([frame]).flatMap((patch) => (patch.row === null ? [] : [patch.row])),
  );
  const text = JSON.stringify;
  const isOf = (row: JsonObject) => (read: Readonly<Record<string, unknown>>) =>
    Object.entries(row).every(([column, value]) => text(read[column]) === text(value));
  return rows.filter((row) => !returned.some(isOf(row))).map((row) => text(row));
};

beforeEach(() => {
  resetQueries();
  table = [];
  position = 1;
  reads = 0;
  turnstile = Promise.resolve();
  returned = [];
});

describe.each(Object.entries(VIEWS))('%s', (_name, view) => {
  test.each([[true], [false]])(
    'is what the socket shows, as over HTTP (positioned %p)',
    async (positioned) => {
      table = [note('a', { rank: 1 }), note('b', { rank: 2, hidden: true })];
      const { registry, http } = nodeOf(view, { positioned });
      const page = new Page(registry, 'alice');
      await page.open();
      const changes = [
        () => write('insert', note('c', { rank: 0, hidden: true })),
        () => write('insert', note('d', { rank: 3 })),
        () => write('update', note('a', { rank: 1, nick: 'raw-new', body: 'raw-new-body' })),
        () => write('update', note('b', { rank: 2, hidden: true, nick: 'raw-other' })),
        () => write('update', note('d', { rank: 0.5 })),
        () => write('update', note('a', { rank: 9, hidden: true })),
        () => write('update', note('b', { rank: 2, hidden: false })),
        () => write('delete', note('c')),
        () => write('insert', note('e', { rank: 2 })),
      ];
      for (const change of changes) {
        await registry.deliver(change());
        const fresh = page.take();
        expect(unread(fresh)).toEqual([]);
        expect(snapshotsOf(fresh)).toEqual([]);
        expect(page.rows).toEqual(await http());
      }
    },
  );

  test('is what the first row of an empty window arrives as, in one insert', async () => {
    const { registry, http } = nodeOf(view);
    const page = new Page(registry, 'alice');
    await page.open();
    await registry.deliver(write('insert', note('a', { hidden: true })));
    const fresh = page.take();
    expect(snapshotsOf(fresh)).toEqual([]);
    expect(patchesOf(fresh)).toEqual([
      expect.objectContaining({ op: 'insert', id: 'a', index: 0, row: (await http())[0] }),
    ]);
  });

  test('is what a page away for the changes resumes onto', async () => {
    table = [note('a', { rank: 1 })];
    const { registry, http } = nodeOf(view);
    const page = new Page(registry, 'alice');
    await page.open();
    // Holds the window open while the other is away.
    await new Page(registry, 'bob').open();
    const cursor = page.cursor;
    registry.unsubscribe(`s-alice-1`, 'alice');
    await registry.deliver(write('insert', note('b', { rank: 0, hidden: true })));
    await registry.deliver(write('update', note('a', { rank: 1, nick: 'raw-new' })));
    const frame = await page.open(cursor);
    expect(frame.type).toBe('patch');
    expect(unread([frame])).toEqual([]);
    expect(page.rows).toEqual(await http());
  });
});

describe('a read that is ahead of the change that asked for it', () => {
  /** Holds every read at the door until `open()`: what is written meanwhile, it returns. */
  const hold = (): (() => void) => {
    let open = (): void => undefined;
    turnstile = new Promise((resolve) => {
      open = resolve;
    });
    return () => open();
  };
  /** Until the read behind the change just handed over is at the door. */
  const reading = async (): Promise<void> => {
    const before = reads;
    for (let turn = 0; turn < 1_000 && reads === before; turn += 1) await Promise.resolve();
    expect(reads).toBe(before + 1);
  };
  const settled = async (work: readonly Promise<unknown>[]): Promise<void> => {
    await Promise.all(work);
  };

  test.each([[true], [false]])(
    'a row it already returned is not inserted twice, nor out of place (positioned %p)',
    async (positioned) => {
      table = [note('m', { rank: 5 })];
      const { registry, http } = nodeOf(VIEWS['a mask'] ?? expect.unreachable(), { positioned });
      const page = new Page(registry, 'alice');
      await page.open();
      const open = hold();
      const first = registry.deliver(write('insert', note('z', { rank: 9 })));
      await reading();
      const rest = [
        registry.deliver(write('insert', note('a', { rank: 1 }))),
        registry.deliver(write('update', note('m', { rank: 0 }))),
      ];
      open();
      await settled([first, ...rest]);
      const fresh = page.take();
      expect(snapshotsOf(fresh)).toEqual([]);
      const inserted = patchesOf(fresh).filter((patch) => patch.op === 'insert');
      expect(inserted.map((patch) => patch.id)).toEqual(['a', 'z']);
      expect(page.rows).toEqual(await http());
    },
  );

  test.each([[true], [false]])(
    'a row deleted before the read is not left behind (positioned %p)',
    async (positioned) => {
      table = [note('m', { rank: 5 })];
      const { registry, http } = nodeOf(VIEWS['a mask'] ?? expect.unreachable(), { positioned });
      const page = new Page(registry, 'alice');
      await page.open();
      const open = hold();
      const work = [registry.deliver(write('insert', note('a', { rank: 1 })))];
      await reading();
      work.push(registry.deliver(write('delete', note('a'))));
      work.push(registry.deliver(write('update', note('m', { rank: 5, nick: 'raw-new' }))));
      work.push(registry.deliver(write('delete', note('m'))));
      open();
      await settled(work);
      page.take();
      expect(page.rows).toEqual([]);
      expect(await http()).toEqual([]);
      // And one deleted after it goes on its own change.
      await registry.deliver(write('insert', note('b')));
      await registry.deliver(write('delete', note('b')));
      page.take();
      expect(page.rows).toEqual([]);
    },
  );

  /** Three pages on one window, and ten rows written in one tick. */
  const burst = async (keyed: boolean, positioned = true) => {
    const { registry, http } = nodeOf(VIEWS['a mask'] ?? expect.unreachable(), { positioned });
    const pages = ['alice', 'bob', 'cid'].map((id) => new Page(registry, id));
    for (const page of pages) await page.open();
    const before = reads;
    const letters = [...'0123456789'];
    await settled(
      letters.map((at) =>
        registry.deliver(write('insert', note(`n${at}`), keyed ? digest(at) : null)),
      ),
    );
    const taken = reads - before;
    const now = await http();
    const seen = pages.map((page) => page.take());
    for (const page of pages) expect(page.rows).toEqual(now);
    return { registry, taken, seen, writes: letters.map(digest) };
  };

  test('the changes of one tick are one read a window, however many pages show it', async () => {
    const { registry, taken, seen } = await burst(false);
    expect(taken).toBe(1);
    for (const frames of seen) {
      expect(frames).toHaveLength(1);
      // At the position the read claims, which is past the change that asked for it.
      const at = new Set(patchesOf(frames).map((patch) => patch.lsn));
      expect([...at]).toEqual([expect.stringContaining(formatLsn(position))]);
      expect(frames).toMatchObject([{ lsn: [...at][0] }]);
    }
    // Returned by a read ahead of the feed is not out of date: nothing was refused.
    expect(registry.staleChanges).toBe(0);
  });

  test.each([[true], [false]])(
    'each of their writes is named, so the page that made one settles it (positioned %p)',
    async (positioned) => {
      const { seen, writes } = await burst(true, positioned);
      for (const frames of seen) {
        const named = frames.flatMap((frame) =>
          frame.type === 'patch' ? (frame.writes ?? []) : [],
        );
        expect(named).toEqual(writes);
        expect(snapshotsOf(frames)).toEqual([]);
      }
    },
  );

  test('one it returned is told apart from one the feed brings twice', async () => {
    const { registry } = nodeOf(VIEWS['a mask'] ?? expect.unreachable());
    const page = new Page(registry, 'alice');
    await page.open();
    const twice = [
      write('insert', note('a'), digest('a')),
      write('insert', note('b'), digest('b')),
    ];
    await settled([...twice, ...twice].map((change) => registry.deliver(change)));
    expect(page.take()).toHaveLength(2);
    expect(registry.staleChanges).toBe(2);
  });

  test('a read that fails marks the window, and it is read again though nobody asks', async () => {
    const timers = new Set<() => void>();
    const schedule: Scheduler = (run) => {
      timers.add(run);
      return () => void timers.delete(run);
    };
    const { registry, http } = nodeOf(VIEWS['a mask'] ?? expect.unreachable(), { schedule });
    const page = new Page(registry, 'alice');
    await page.open();
    turnstile = Promise.reject(new TypeError('no connection'));
    const failed = registry.deliver(write('insert', note('a')));
    const covered = registry.deliver(write('insert', note('b')));
    const outcomes = await Promise.allSettled([failed, covered]);
    expect(outcomes[0]?.status).toBe('rejected');
    expect(page.take()).toEqual([]);
    turnstile = Promise.resolve();
    expect(timers.size).toBe(1);
    for (const run of [...timers]) run();
    await turns(3);
    page.take();
    expect(page.rows).toEqual(await http());
  });
});

describe('what a change costs', () => {
  test('a delete is one read, and none where the window does not hold the row', async () => {
    table = [note('a'), note('b')];
    const { registry } = nodeOf(VIEWS['a mask'] ?? expect.unreachable());
    const page = new Page(registry, 'alice');
    await page.open();
    const before = reads;
    await registry.deliver(write('delete', note('a')));
    expect(patchesOf(page.take())).toEqual([expect.objectContaining({ op: 'delete', id: 'a' })]);
    expect(reads).toBe(before + 1);
    await registry.deliver(write('delete', note('a')));
    expect(reads).toBe(before + 1);
  });

  test('those that leave together are one read as well', async () => {
    table = [...'abcdefgh'].map((id) => note(id));
    const { registry } = nodeOf(VIEWS['a mask'] ?? expect.unreachable());
    const page = new Page(registry, 'alice');
    await page.open();
    const before = reads;
    const gone = [...'abcdef'].map((id) => write('delete', note(id)));
    await Promise.all(gone.map((change) => registry.deliver(change)));
    page.take();
    expect(page.rows.map((row) => row.id)).toEqual(['g', 'h']);
    expect(reads).toBe(before + 1);
  });

  test('a row that leaves changes what the read says of those that stay', async () => {
    table = [note('a'), note('b')];
    const { registry, http } = nodeOf(({ id, rank }) => ({ id, rank, of: table.length }));
    const page = new Page(registry, 'alice');
    await page.open();
    await registry.deliver(write('delete', note('b')));
    page.take();
    expect(page.rows).toEqual([expect.objectContaining({ id: 'a', of: 1 })]);
    expect(page.rows).toEqual(await http());
  });

  test('a row that leaves a full window brings the next one, on that change', async () => {
    table = ['a', 'b', 'c'].map((id) => note(id));
    const { registry } = nodeOf(VIEWS['a mask'] ?? expect.unreachable(), { limit: 2 });
    const page = new Page(registry, 'alice');
    await page.open();
    await registry.deliver(write('delete', note('a')));
    expect(patchesOf(page.take())).toEqual([
      expect.objectContaining({ op: 'delete', id: 'a' }),
      expect.objectContaining({ op: 'insert', id: 'c', index: 1 }),
    ]);
    expect(page.rows.map((row) => row.id)).toEqual(['b', 'c']);
  });

  test('a write that changes no column the read returns still names itself, by its row', async () => {
    table = [note('a')];
    const { registry } = nodeOf(({ id, rank }) => ({ id, rank }));
    const page = new Page(registry, 'alice');
    await page.open();
    await registry.deliver(write('update', note('a', { nick: 'raw-new' }), digest('a')));
    expect(page.take()).toEqual([
      expect.objectContaining({
        type: 'patch',
        patches: [expect.objectContaining({ op: 'update', row: { id: 'a' } })],
        writes: [digest('a')],
      }),
    ]);
  });
});
