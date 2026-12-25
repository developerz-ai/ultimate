// Single responsibility: which rows a cache fill may be made of. Its answer is served to everyone for
// the entry's whole lease, so no row the REQUEST read before the last bust may be in it: not one a page
// preloaded, not one its memo holds. What it read since is, or a loop is a statement a turn. Embedded PGlite, so a row answered is a row the table held.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import {
  declareTags,
  invalidateTags,
  isolateDeclaredTags,
  isolateTiers,
  lruTier,
  registerRevalidator,
  registerTier,
  resetTiers,
  tag,
} from '@ultimat3/cache';
import { type Ctx, ctxOf, runWithContext, systemClock, useContext } from '@ultimat3/core';
import {
  type DbClient,
  generateMigration,
  pgliteClient,
  raw,
  replicatedClient,
  type SqlFragment,
  setDbClient,
  statementsOf,
  withReplicaReads,
} from '@ultimat3/db';
import { clearRegistry, entity, postgresRepo, text, uuid } from '@ultimat3/entity';
import { readOnce, readThrough } from './cache';
import { sharedTier } from './shared-tier-fixture';

const PGLITE_BOOT_MS = 30_000;
const WRITERS = 20;
const idAt = (n: number): string => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;

const restoreTags = isolateDeclaredTags();
declareTags(['writer', 'shelf']);
const WRITER = tag('writer');
let restoreTiers: (() => void) | undefined;

const writers = entity('fillrow_writers', {
  columns: { id: uuid().primaryKey(), name: text() },
});
const books = entity('fillrow_books', {
  columns: { id: uuid().primaryKey(), writerId: uuid().references(() => writers.id) },
});

const pg = pgliteClient();
const sent: SqlFragment[] = [];
const counted: DbClient = {
  ...pg,
  query: (fragment) => {
    sent.push(fragment);
    return pg.query(fragment);
  },
};

beforeAll(async () => {
  setDbClient(counted);
  const { up } = generateMigration({
    entities: [writers.$describe(), books.$describe()],
    name: 'fill rows',
    now: new Date('2026-12-24T00:00:00.000Z'),
  });
  for (const statement of statementsOf(up)) await pg.execute(raw(statement));
  for (let n = 1; n <= WRITERS; n += 1) {
    await postgresRepo(writers).insert({ id: idAt(n), name: 'old' });
    await postgresRepo(books).insert({ id: idAt(100 + n), writerId: idAt(n) });
  }
}, PGLITE_BOOT_MS);

beforeEach(async () => {
  restoreTiers = isolateTiers();
  resetTiers();
  registerTier(lruTier());
  await pg.execute(raw(`update fillrow_writers set name = 'old'`));
  sent.length = 0;
});

afterEach(() => restoreTiers?.());

afterAll(async () => {
  setDbClient(undefined);
  clearRegistry();
  restoreTags();
  await pg.close();
});

const writer = (n: number) => postgresRepo(writers).findById(idAt(n));
const cached = <T>(ctx: Ctx, key: string, run: () => Promise<T>): Promise<T> =>
  readThrough(ctx, key, 300_000, run, [WRITER]);
/** What the next visitor is served, in a request of their own. */
const visitor = (n: number) => inRequest((ctx) => cachedWriter(ctx, n));
/** Another request's write: no statement of ours, so nothing here counted it. */
const elsewhere = () => pg.execute(raw(`update fillrow_writers set name = 'new'`));
const lookups = () => sent.filter(({ text }) => text.includes('from "fillrow_writers"'));
const reads = (): number => lookups().length;
/** Ids asked for, over every statement: each one's binds but its `limit`. */
const asked = (): number => lookups().reduce((sum, { values }) => sum + values.length - 1, 0);
const cachedWriter = (ctx: Ctx, n: number) => cached(ctx, `writer:${String(n)}`, () => writer(n));
const inRequest = <T>(work: (ctx: Ctx) => Promise<T>): Promise<T> => {
  const ctx = ctxOf({});
  return runWithContext(ctx, () => work(useContext()));
};

const bust = () => runWithContext(ctxOf({}), () => invalidateTags([WRITER]));
const statements = (count: number) => expect(reads()).toBe(count);

describe('a row the request read before a bust is in no entry', () => {
  test('one a page preloaded', async () => {
    await inRequest(async (ctx) => {
      await postgresRepo(books).findMany();
      expect((await writer(1))?.name).toBe('old');
      await elsewhere();
      await bust();
      expect((await cachedWriter(ctx, 2))?.name).toBe('new');
    });
    expect((await visitor(2))?.name).toBe('new');
  });

  // The tiers are cleared at once; pages rendered again, the peers and the edge come after, and only
  // then is the bust reported. A row from before it was stored behind it for that whole time.
  test('nor while the bust is still going on', async () => {
    const edge = Promise.withResolvers<void>();
    registerRevalidator(
      () => undefined,
      () => edge.promise.then(() => []),
    );
    await inRequest(async (ctx) => {
      await postgresRepo(books).findMany();
      expect((await writer(1))?.name).toBe('old');
      await elsewhere();
      const busting = bust();
      expect((await cachedWriter(ctx, 2))?.name).toBe('new');
      edge.resolve();
      await busting;
    });
    expect((await visitor(2))?.name).toBe('new');
  });

  test('nor one a fill beside it read, when the bust comes while the tiers are asked', async () => {
    const shared = sharedTier();
    const gate = Promise.withResolvers<void>();
    registerTier({
      ...shared,
      get: (key) => (key === 'writer:2' ? gate.promise.then(() => undefined) : shared.get(key)),
    });
    await inRequest(async (ctx) => {
      await postgresRepo(books).findMany();
      const waiting = cachedWriter(ctx, 2);
      expect((await cachedWriter(ctx, 1))?.name).toBe('old');
      await elsewhere();
      await bust();
      gate.resolve();
      expect((await waiting)?.name).toBe('new');
    });
  });

  // Its own fence is sampled once the tiers have answered, so it cannot see a bust from before that.
  test("nor when that bust is another process's, and only the shared tier has heard of it", async () => {
    const shared = sharedTier();
    const gate = Promise.withResolvers<void>();
    registerTier({
      ...shared,
      get: (key) => (key === 'writer:2' ? gate.promise.then(() => undefined) : shared.get(key)),
    });
    await inRequest(async (ctx) => {
      await postgresRepo(books).findMany();
      const waiting = cachedWriter(ctx, 2);
      expect((await cachedWriter(ctx, 1))?.name).toBe('old');
      await elsewhere();
      await shared.invalidateTags([WRITER]);
      gate.resolve();
      expect((await waiting)?.name).toBe('new');
    });
  });

  test('nor when the fill before it was on another tag', async () => {
    await inRequest(async (ctx) => {
      await postgresRepo(books).findMany();
      await readThrough(ctx, 'shelf', 300_000, () => writer(1), [tag('shelf')]);
      await elsewhere();
      await bust();
      expect((await cachedWriter(ctx, 2))?.name).toBe('new');
    });
  });

  test('nor one the fill before it read, on the same tag', async () => {
    await inRequest(async (ctx) => {
      await postgresRepo(books).findMany();
      expect((await cachedWriter(ctx, 1))?.name).toBe('old');
      await elsewhere();
      await bust();
      expect((await cachedWriter(ctx, 2))?.name).toBe('new');
    });
  });

  test('one its memo holds', async () => {
    const card = (ctx: Ctx) => cached(ctx, 'card', () => readOnce(ctx, 'plain', () => writer(1)));
    await inRequest(async (ctx) => {
      expect((await readOnce(ctx, 'plain', () => writer(1)))?.name).toBe('old');
      await elsewhere();
      await bust();
      expect((await card(ctx))?.name).toBe('new');
    });
    expect((await inRequest(card))?.name).toBe('new');
  });

  // The process that wrote cleared the shared entry; this one hears of the bust a moment later.
  test('nor when only the shared tier has heard of it', async () => {
    const shared = sharedTier();
    registerTier(shared);
    const card = (ctx: Ctx) => cached(ctx, 'card', () => readOnce(ctx, 'plain', () => writer(1)));
    await inRequest(async (ctx) => {
      await postgresRepo(books).findMany();
      expect((await writer(1))?.name).toBe('old');
      await readOnce(ctx, 'plain', () => writer(1));
      await elsewhere();
      await shared.invalidateTags([WRITER]);
      expect((await cachedWriter(ctx, 2))?.name).toBe('new');
      expect((await card(ctx))?.name).toBe('new');
    });
    await bust();
    expect((await visitor(2))?.name).toBe('new');
  });

  // Until then the row the page preloaded is as good as any: nothing here says it has changed.
  test("with this process' tiers alone, hearing of it clears the entry", async () => {
    await inRequest(async (ctx) => {
      await postgresRepo(books).findMany();
      expect((await cachedWriter(ctx, 1))?.name).toBe('old');
      await elsewhere();
      expect((await cachedWriter(ctx, 2))?.name).toBe('old');
    });
    expect((await visitor(2))?.name).toBe('old');
    await bust();
    expect((await visitor(2))?.name).toBe('new');
  });
});

describe('a row read from a replica that is behind is in no entry of a tag', () => {
  /** A standby stopped before the write: it answers from the rows it had. */
  const behind = async (): Promise<DbClient> => {
    const rows = await pg.query<{ id: string; name: string }>(
      raw('select id, name from fillrow_writers'),
    );
    return {
      ...pg,
      query: async <T>(fragment: SqlFragment) =>
        fragment.text.includes('from "fillrow_writers"')
          ? (rows.filter((row) => fragment.values.includes(row.id)) as T[])
          : pg.query<T>(fragment),
    };
  };
  const withReplica = async (work: (ctx: Ctx) => Promise<void>): Promise<void> => {
    setDbClient(replicatedClient(pg, await behind()));
    try {
      await elsewhere();
      await withReplicaReads(() =>
        inRequest(async (ctx) => {
          // A fill before: what is read from here on is late enough, and still the replica's.
          await cachedWriter(ctx, 3);
          await work(ctx);
        }),
      );
      expect((await visitor(2))?.name).toBe('new');
    } finally {
      setDbClient(counted);
    }
  };

  test('one a page preloaded there', () =>
    withReplica(async (ctx) => {
      await postgresRepo(books).findMany();
      expect((await writer(1))?.name).toBe('old');
      expect((await cachedWriter(ctx, 2))?.name).toBe('new');
    }));

  test('one its memo holds from there', () =>
    withReplica(async (ctx) => {
      const plain = () => readOnce(ctx, 'plain', () => writer(2));
      expect((await plain())?.name).toBe('old');
      expect((await cached(ctx, 'writer:2', plain))?.name).toBe('new');
    }));

  test('one looked up in the same instant, by a read that is content with the replica', () =>
    withReplica(async (ctx) => {
      const gate = Promise.withResolvers<void>();
      const plain = gate.promise.then(() => writer(1));
      const fill = cached(ctx, 'writer:2', () => gate.promise.then(() => writer(2)));
      await new Promise((resolve) => setTimeout(resolve, 0));
      gate.resolve();
      expect((await plain)?.name).toBe('old');
      expect((await fill)?.name).toBe('new');
    }));
});

describe('and a fill still batches', () => {
  const each = async (ctx: Ctx, work: (ctx: Ctx, n: number) => Promise<unknown>) => {
    await postgresRepo(books).findMany();
    for (let n = 1; n <= WRITERS; n += 1) await work(ctx, n);
  };

  test('a loop inside one fill: the page, and one statement for its writers', async () => {
    registerTier(sharedTier());
    const names = await inRequest((ctx) =>
      cached(ctx, 'shelf', async () => {
        const found: (string | undefined)[] = [];
        for (const book of (await postgresRepo(books).findMany()).rows) {
          found.push((await postgresRepo(writers).findById(book.writerId))?.name);
        }
        return found;
      }),
    );
    expect(names).toEqual(Array.from({ length: WRITERS }, () => 'old'));
    expect(reads()).toBe(1);
  });

  test.each(["this process'", 'a shared'])(
    'fills started together: one statement, in %s tier',
    async (where) => {
      if (where === 'a shared') registerTier(sharedTier());
      await inRequest(async (ctx) => {
        const { rows } = await postgresRepo(books).findMany();
        await Promise.all(rows.map((_, at) => cachedWriter(ctx, at + 1)));
      });
      expect(reads()).toBe(1);
    },
  );

  const perRow = (ctx: Ctx, n: number) =>
    readThrough(ctx, `writer:${String(n)}`, 300_000, () => writer(n), [tag('writer', idAt(n))]);

  test.each([
    ["this process'", 'one tag', cachedWriter],
    ["this process'", 'a tag per row', perRow],
    ['a shared', 'one tag', cachedWriter],
    ['a shared', 'a tag per row', perRow],
  ] as const)(
    'fills one after another: one statement, in %s tier, %s',
    async (where, _, lookup) => {
      if (where === 'a shared') registerTier(sharedTier());
      await inRequest((ctx) => each(ctx, lookup));
      statements(1);
    },
  );

  // The page is opened again carefully: one lookup alone, then eight, then the rest of it.
  const REOPENED = 3;

  test('and after a bust three more, however many start together', async () => {
    const shared = sharedTier();
    registerTier(shared);
    await inRequest(async (ctx) => {
      const { rows } = await postgresRepo(books).findMany();
      await cachedWriter(ctx, 1);
      statements(1);
      await elsewhere();
      await shared.invalidateTags([WRITER]);
      const again = await Promise.all(rows.map((_, at) => cachedWriter(ctx, at + 1)));
      expect(new Set(again.map((row) => row?.name))).toEqual(new Set(['old', 'new']));
      // The first is this process's own copy, until it hears of the bust.
      expect(again.filter((row) => row?.name === 'old')).toHaveLength(1);
    });
    statements(1 + REOPENED);
  });

  test("the request's own bust between two of them: the row from after it, and three statements more", async () => {
    registerTier(sharedTier());
    const names: (string | undefined)[] = [];
    await inRequest((ctx) =>
      each(ctx, async (_, n) => {
        if (n === 3) {
          await elsewhere();
          await invalidateTags([WRITER]);
        }
        names.push((await cachedWriter(ctx, n))?.name);
      }),
    );
    expect(names).toEqual(['old', 'old', ...Array.from({ length: WRITERS - 2 }, () => 'new')]);
    statements(1 + REOPENED);
  });

  test('rows a page preloaded on a replica: one statement, on the primary', async () => {
    const onReplica: string[] = [];
    const replica: DbClient = {
      ...pg,
      query: (fragment) => {
        onReplica.push(fragment.text);
        return pg.query(fragment);
      },
    };
    registerTier(sharedTier());
    setDbClient(replicatedClient(counted, replica));
    try {
      await withReplicaReads(() => inRequest((ctx) => each(ctx, cachedWriter)));
    } finally {
      setDbClient(counted);
    }
    expect(onReplica.filter((text) => text.includes('from "fillrow_writers"'))).toEqual([]);
    statements(1);
  });

  // Nothing vouches for a row read before the fill then: each is read again, and none is older.
  test('a shared tier that cannot be asked: a statement each, and never an old row', async () => {
    const shared = sharedTier();
    registerTier({ ...shared, fence: () => Promise.reject(new TypeError('redis is away')) });
    const names: (string | undefined)[] = [];
    await inRequest((ctx) =>
      each(ctx, async (_, n) => {
        if (n === 3) await elsewhere();
        names.push((await cachedWriter(ctx, n))?.name);
      }),
    );
    expect(names).toEqual(['old', 'old', ...Array.from({ length: WRITERS - 2 }, () => 'new')]);
    statements(WRITERS);
    // Its own row and at most eight more, where the page again would be every writer per entry.
    expect(asked()).toBeLessThan(WRITERS * 10);
  });

  test('a shared tier that lost one answer holds up the fills of five seconds, not of the process', async () => {
    const shared = sharedTier();
    let asks = 0;
    registerTier({
      ...shared,
      // The stack's own sample comes first; the second is the one every later fill relies on.
      fence: (scope) => {
        asks += 1;
        return asks === 2 ? new Promise(() => undefined) : (shared.fence?.(scope) as never);
      },
    });
    let at = Date.parse('2026-12-24T10:00:00Z');
    const clock = { ...systemClock, now: () => new Date(at) };
    const ctx = ctxOf({ clock });
    await runWithContext(ctx, async () => {
      void cachedWriter(ctx, 1);
      while (asks < 2) await new Promise((resolve) => setTimeout(resolve, 0));
      at += 5_000;
      expect((await cachedWriter(ctx, 2))?.name).toBe('old');
    });
  });
});

// Another process writes the rows and busts the shared tier while a request loops over them. After
// every loop, whatever the shared tier still holds is what the table holds.
describe('a bust at any turn of a loop', () => {
  test.each([
    ['one after another', false],
    ['started together', true],
  ])('leaves no old row in the shared tier: %s', async (_, together) => {
    for (let turn = 0; turn < 40; turn += 1) {
      resetTiers();
      await pg.execute(raw(`update fillrow_writers set name = 'old'`));
      const shared = sharedTier();
      registerTier(shared);
      const race = async () => {
        for (let waited = 0; waited < turn; waited += 1) {
          await new Promise((resolve) => setTimeout(resolve, 0));
        }
        await elsewhere();
        await shared.invalidateTags([WRITER]);
      };
      const loop = inRequest(async (ctx) => {
        await postgresRepo(books).findMany();
        const some = [1, 2, 3, 4, 5];
        if (together) await Promise.all(some.map((n) => cachedWriter(ctx, n)));
        else for (const n of some) await cachedWriter(ctx, n);
      });
      await Promise.all([loop, race()]);
      for (const n of [1, 2, 3, 4, 5]) {
        const held = await shared.get<{ name: string }>(`writer:${String(n)}`);
        expect([turn, held?.value.name ?? 'new']).toEqual([turn, 'new']);
      }
    }
  });
});
