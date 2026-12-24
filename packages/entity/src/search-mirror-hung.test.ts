// An index call that never answers, and one still waiting when the process is told to stop. A half-open
// socket held every later write of the process behind it with no log line, and a rollout threw away
// committed writes nobody had counted as work.

import { afterAll, afterEach, beforeEach, describe, expect, jest, test } from 'bun:test';
import {
  configureLifecycle,
  ctxOf,
  drain,
  installLogSink,
  resetLifecycle,
  runWithContext,
  shutdownHookCount,
  userActor,
} from '@ultimat3/core';
import { text, timestamp, uuid } from './columns';
import { database, memoryDriver } from './database';
import { entity } from './entity';
import { clearRegistry } from './registry';
import type { SearchIndex } from './search-index';
import { installSearchIndex } from './search-index-installed';
import { memorySearchIndex } from './search-index-memory';
import {
  MAX_LATE_IDS,
  SEARCH_INDEX_DEADLINE_MS,
  SEARCH_INDEX_WRITE_FAILED,
  sendDocuments,
  sendRemovals,
} from './search-mirror-send';

const ORG = '00000000-0000-7000-8000-00000000000a';
const idAt = (n: number): string => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;

const notes = entity('shung_notes', {
  columns: {
    id: uuid().primaryKey(),
    orgId: uuid().tenant(),
    title: text().searchable(),
    updatedAt: timestamp().defaultNow().onUpdateNow(),
  },
});

const tags = entity('shung_tags', {
  columns: {
    id: uuid().primaryKey(),
    orgId: uuid().tenant(),
    label: text().searchable(),
    updatedAt: timestamp().defaultNow().onUpdateNow(),
  },
});

let release: (() => void) | undefined;
const open = () => database({ notes, tags }, { driver: memoryDriver() });
let db = open();
let restoreLog: (() => void) | undefined;
let lines: string[] = [];
const failures = () => lines.filter((line) => line.includes(SEARCH_INDEX_WRITE_FAILED));

beforeEach(() => {
  db = open();
  lines = [];
  restoreLog = installLogSink((line) => {
    lines.push(line);
  });
  resetLifecycle();
  configureLifecycle({ readinessGraceMs: 0 });
});
afterEach(() => {
  jest.useRealTimers();
  release?.();
  release = undefined;
  restoreLog?.();
  resetLifecycle();
});
afterAll(() => {
  clearRegistry();
});

/**
 * An index whose first `held` calls of `op`, past the first `answered`, wait for `answer()`; the rest
 * are the memory index's own.
 */
const holding = (held: number, op: 'index' | 'remove' = 'index', answered = 0) => {
  const inner = memorySearchIndex();
  let gate = Promise.withResolvers<void>();
  let calls = 0;
  let lost = false;
  const asked = async (called: typeof op) => {
    if (called !== op) return;
    calls += 1;
    if (calls > answered && calls <= answered + held) await gate.promise;
  };
  const index: SearchIndex = {
    ...inner,
    index: async (documents, options) => {
      await asked('index');
      await inner.index(documents, options);
    },
    remove: async (scope, ids, version) => {
      await asked('remove');
      await inner.remove(scope, ids, version);
      if (lost) await Promise.reject(new TypeError('connection reset'));
    },
  };
  release = installSearchIndex(index);
  return {
    answer: () => gate.resolve(),
    /** Applied, and the connection gone before it could say so. */
    applyAndFail: () => {
      lost = true;
      gate.resolve();
    },
    /** The next `held` calls wait too. */
    again: () => {
      calls = 0;
      gate = Promise.withResolvers<void>();
    },
    calls: () => calls,
    index,
    inner,
  };
};

const asMember = <T>(fn: () => Promise<T>): Promise<T> =>
  runWithContext(ctxOf({ actor: userActor({ id: 'member-1', orgId: ORG }) }), fn);
const insert = (n: number) =>
  asMember(() => db.notes.insert({ id: idAt(n), orgId: ORG, title: 'zebra' }));
const found = async (index: SearchIndex) =>
  (await index.query({ entity: notes.$name, tenant: ORG, term: 'zebra' })).map((hit) => hit.id);
const turns = async (): Promise<void> => {
  for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
};

describe('an index call that never answers', () => {
  test('is given up at its deadline and named, and the writes behind it are indexed', async () => {
    jest.useFakeTimers();
    const index = holding(1);
    for (const n of [1, 2, 3]) await insert(n);
    await turns();
    jest.advanceTimersByTime(SEARCH_INDEX_DEADLINE_MS - 1);
    await turns();
    expect(index.calls()).toBe(1);
    expect(failures()).toEqual([]);

    jest.advanceTimersByTime(1);
    await turns();
    expect(await found(index.inner)).toEqual([idAt(2), idAt(3)]);
    expect(failures()).toHaveLength(1);
    expect(failures()[0]).toContain(`did not answer within ${String(SEARCH_INDEX_DEADLINE_MS)} ms`);
    expect(failures()[0]).toContain('reindex(');
  });

  test('answering late it changes nothing newer, and is not reported twice', async () => {
    jest.useFakeTimers();
    const index = holding(1);
    await insert(1);
    await asMember(() => db.notes.update(idAt(1), { title: 'quokka' }));
    await turns();
    jest.advanceTimersByTime(SEARCH_INDEX_DEADLINE_MS);
    await turns();
    index.answer();
    await turns();
    // The first call's document is older than the one the second left.
    expect(await found(index.inner)).toEqual([]);
    expect(failures()).toHaveLength(1);
  });

  test('one that answers in time leaves no timer behind', async () => {
    jest.useFakeTimers();
    holding(0);
    await insert(1);
    await turns();
    expect(jest.getTimerCount()).toBe(0);
  });
});

// A tombstone refuses every document no newer than it, and a row deleted and inserted again within a
// millisecond is none: the removal, arriving last, took the live row out of search.
describe('a removal that arrives after it was given up', () => {
  const removedLate = async () => {
    jest.useFakeTimers();
    const index = holding(1, 'remove');
    await insert(1);
    await asMember(() => db.notes.delete(idAt(1)));
    await insert(1);
    await turns();
    jest.advanceTimersByTime(SEARCH_INDEX_DEADLINE_MS);
    await turns();
    expect(await found(index.inner)).toEqual([idAt(1)]);
    return index;
  };

  test('leaves the row inserted again in search', async () => {
    const index = await removedLate();
    index.answer();
    await turns();
    expect(await found(index.inner)).toEqual([idAt(1)]);
    // The one line of the call given up; nothing was lost after it.
    expect(failures()).toHaveLength(1);
  });

  test('whatever it answers in the end', async () => {
    const index = await removedLate();
    index.applyAndFail();
    await turns();
    expect(await found(index.inner)).toEqual([idAt(1)]);
  });

  test('and out of it, one deleted once more since', async () => {
    const index = await removedLate();
    await asMember(() => db.notes.delete(idAt(1)));
    await turns();
    index.answer();
    await turns();
    expect(await found(index.inner)).toEqual([]);
  });

  test('and with its last text, one written since', async () => {
    const index = await removedLate();
    await asMember(() => db.notes.update(idAt(1), { title: 'zebra quokka' }));
    await turns();
    index.answer();
    await turns();
    const hits = await index.inner.query({ entity: notes.$name, tenant: ORG, term: 'quokka' });
    expect(hits).toEqual([{ id: idAt(1) }]);
  });
});

describe('how many removed ids are remembered', () => {
  const scope = { entity: notes.$name, tenant: ORG };
  const document = { ...scope, id: 'n:0', version: 1, fields: { title: 'zebra' } };
  /** `count` removals given up, the first of them inserted again, and the call answered in the end. */
  const lateOf = async (count: number, index: ReturnType<typeof holding>) => {
    const ids = Array.from({ length: count }, (_, n) => `n:${String(n)}`);
    sendRemovals(index.index, { ...scope, op: 'delete', version: 1, ids });
    sendDocuments(index.index, [document]);
    await turns();
    jest.advanceTimersByTime(SEARCH_INDEX_DEADLINE_MS);
    await turns();
    index.answer();
    await turns();
    return found(index.inner);
  };

  test('so many, and a removal past them is left to the rebuild its line asks for', async () => {
    jest.useFakeTimers();
    expect(await lateOf(MAX_LATE_IDS + 1, holding(1, 'remove'))).toEqual([]);
    expect(failures()[0]).toContain('reindex(');
  });

  test('and one that was answered makes room for the next', async () => {
    jest.useFakeTimers();
    const index = holding(1, 'remove');
    expect(await lateOf(MAX_LATE_IDS, index)).toEqual(['n:0']);
    index.again();
    expect(await lateOf(1, index)).toEqual(['n:0']);
  });
});

test('a call that failed names every entity it carried', async () => {
  const inner = memorySearchIndex();
  release = installSearchIndex({ ...inner, index: () => Promise.reject(new TypeError('refused')) });
  const effects: (() => void)[] = [];
  const tx = {
    id: 'both',
    onCommit: (effect: () => void) => void effects.push(effect),
    onRollback: () => undefined,
  };
  await asMember(async () => {
    await db.notes.insert({ id: idAt(1), orgId: ORG, title: 'zebra' }, { tx });
    await db.tags.insert({ id: idAt(2), orgId: ORG, label: 'zebra' }, { tx });
  });
  for (const effect of effects) effect();
  await turns();
  expect(failures().map((line) => JSON.parse(line).entity)).toEqual([notes.$name, tags.$name]);
});

describe('a process told to stop', () => {
  test('waits for the writes its index has not answered yet', async () => {
    const index = holding(1);
    await insert(1);
    await insert(2);
    let stopped = false;
    const stopping = drain('SIGTERM').then(() => {
      stopped = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(stopped).toBe(false);
    index.answer();
    await stopping;
    expect(await found(index.inner)).toEqual([idAt(1), idAt(2)]);
    expect(failures()).toEqual([]);
  });

  test('and no longer than its own deadline, saying in one line what the index never answered', async () => {
    configureLifecycle({ readinessGraceMs: 0, deadlineMs: 50 });
    const index = holding(1, 'index', 2);
    await insert(5);
    await turns();
    // Answered: the one before, and the first of these, which are all sent by then.
    await Promise.all([6, 1, 2, 3].map(insert));
    await asMember(() => db.tags.insert({ id: idAt(4), orgId: ORG, label: 'zebra' }));
    await drain('SIGTERM');
    expect(lines.some((line) => line.includes('X_SHUTDOWN_TIMEOUT'))).toBe(true);
    expect(failures()).toHaveLength(1);
    const { cause, fix } = JSON.parse(failures()[0] ?? '{}');
    expect(cause).toBe(
      "the process stopped before the 'memory' search index answered 4 rows: 3 of shung_notes, 1 of shung_tags",
    );
    expect(fix).toContain("reindex({ name: 'reindex-shung_notes'");
    expect(fix).toContain("reindex({ name: 'reindex-shung_tags'");
    index.answer();
  });

  test('and says nothing once every write was answered', async () => {
    holding(0);
    await insert(1);
    await turns();
    expect(shutdownHookCount()).toBe(0);
    await drain('SIGTERM');
    expect(failures()).toEqual([]);
  });
});
