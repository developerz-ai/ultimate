// `eq`, `neq` and `in` on a `json()` column: one meaning on the memory driver and on Postgres. An
// object was `X_SQL_UNSAFE` there and no row here, a number or an array a failed statement there.
// `json-operand.live.test.ts` runs the same table through the production client.

import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { logger } from '@ultimat3/core';
import { generateMigration, pgliteClient, raw, setDbClient, statementsOf } from '@ultimat3/db';
import { type Database, type Driver, database, memoryDriver } from './database';
import type { EntityError } from './errors';
import { resetJsonTextNotices } from './json-operand';
import {
  declareDocs,
  docs,
  EQUAL,
  HELD,
  idOf,
  JSON_TEXT,
  NOT_EQUAL,
  seedDocs,
} from './json-operand-fixture';
import { postgresDriver } from './pg-driver';
import { clearRegistry } from './registry';

const PGLITE_BOOT_MS = 30_000;

/** `JSON.rawJSON`: how a number past 2^53 is written with all its digits. No type declares it yet. */
const { rawJSON } = JSON as unknown as { readonly rawJSON: (text: string) => object };

/** Eight characters, and the JSON text of the one no `text` holds. */
const NUL_TEXT = '"\\u0000"';

const client = pgliteClient();

beforeAll(async () => {
  declareDocs();
  setDbClient(client);
  const migration = generateMigration({
    entities: [docs.$describe()],
    name: 'json operand',
    now: new Date('2026-12-25T00:00:00.000Z'),
  });
  for (const statement of statementsOf(migration.up)) await client.execute(raw(statement));
}, PGLITE_BOOT_MS);

afterAll(async () => {
  setDbClient(undefined);
  await client.close();
  clearRegistry();
});

const drivers: readonly (readonly [string, () => Driver])[] = [
  ['memory', () => memoryDriver()],
  ['postgres (embedded)', () => postgresDriver()],
];

describe.each(drivers)('a json() column compared as a value, on %s', (_name, open) => {
  let db: Database<{ docs: typeof docs }>;

  beforeAll(async () => {
    await client.execute(raw('truncate "json_operand_docs"'));
    db = database({ docs }, { driver: open() });
    await seedDocs(db);
  });

  afterEach(() => resetJsonTextNotices());

  const labels = async (
    column: 'data' | 'note',
    op: 'eq' | 'neq' | 'in' | 'contains' | 'contained-by',
    value: unknown,
  ) => (await db.docs.andWhere(column, op, value).all()).map((row) => row.label).sort();

  test.each(EQUAL)('eq and in find %p, neq every other row', async (asked, found) => {
    expect(await labels('data', 'eq', asked)).toEqual([...found].sort());
    expect(await labels('data', 'in', [asked])).toEqual([...found].sort());
    const others = HELD.map(([label]) => label).filter((label) => !found.includes(label));
    expect(await labels('data', 'neq', asked)).toEqual(others.sort());
  });

  test.each(NOT_EQUAL)('%p is another value than every row holds', async (asked) => {
    expect(await labels('data', 'eq', asked)).toEqual([]);
    expect(await labels('data', 'neq', asked)).toHaveLength(HELD.length);
  });

  test('an in list takes values of every shape, and an empty one no row', async () => {
    expect(await labels('data', 'in', [{ a: 1 }, [1, 2], 'draft', 5, true])).toEqual([
      'array',
      'number',
      'object',
      'text',
      'true',
    ]);
    expect(await labels('data', 'in', [])).toEqual([]);
  });

  test('null stays SQL NULL: found by eq and in, excepted by neq, equal to no JSON value', async () => {
    expect(await labels('note', 'eq', null)).toHaveLength(HELD.length - 1);
    expect(await labels('note', 'in', [null, { n: 1 }])).toHaveLength(HELD.length);
    expect(await labels('note', 'neq', null)).toEqual(['object']);
    // An operand nobody set is a NULL parameter, as on every other kind: equal to nothing.
    expect(await labels('note', 'eq', undefined)).toEqual([]);
    expect(await labels('note', 'neq', undefined)).toEqual(['object']);
    // A NULL is distinct from a value, so `neq` answers it.
    expect(await labels('note', 'neq', { n: 1 })).toHaveLength(HELD.length - 1);
  });

  test('a filter, a count and a filtered write read the same rows', async () => {
    expect(await db.docs.where({ data: { a: 1 } }).count()).toBe(1);
    expect(await db.docs.andWhere('data', 'eq', { a: 1 }).updateAll({ label: 'written' })).toBe(1);
    try {
      const row = await db.docs.where({ data: { a: 1 } }).one();
      expect([row?.id, row?.label]).toEqual([idOf(0), 'written']);
      expect(await db.docs.where({ label: 'written' }).count()).toBe(1);
    } finally {
      await db.docs.where({ data: { a: 1 } }).updateAll({ label: 'object' });
    }
  });

  test('JSON text handed as a string finds the value it spells, and says it once', async () => {
    const warn = spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      for (const [text, found] of JSON_TEXT) {
        expect([text, await labels('data', 'eq', text)]).toEqual([text, [...found]]);
        expect([text, await labels('data', 'in', [text])]).toEqual([text, [...found]]);
        const others = HELD.map(([label]) => label).filter((label) => !found.includes(label));
        expect([text, await labels('data', 'neq', text)]).toEqual([text, others.sort()]);
      }
      const said = warn.mock.calls.filter(([message]) => message === 'entity.json.text_operand');
      expect(said).toHaveLength(1);
      expect(said[0]?.[1]).toMatchObject({ column: 'json_operand_docs.data' });
    } finally {
      warn.mockRestore();
    }
  });

  test('a delete written with JSON text leaves the row that holds that very string', async () => {
    const warn = spyOn(logger, 'warn').mockImplementation(() => {});
    const five = await db.docs.where({ label: 'number' }).one();
    try {
      expect(await db.docs.andWhere('data', 'eq', '5').deleteAll()).toBe(1);
      const left = (await db.docs.all()).map((row) => row.label).sort();
      const others = HELD.map(([label]) => label).filter((label) => label !== 'number');
      expect(left).toEqual(others.sort());
    } finally {
      warn.mockRestore();
      if (five !== null) await db.docs.insert(five);
    }
  });

  test('a hop compares what is stored: the string "5" finds itself, as a JSON null does, with no notice', async () => {
    const warn = spyOn(logger, 'warn').mockImplementation(() => {});
    const alike = async (label: string) =>
      (
        await db.docs
          .andWhereNode({
            via: { column: 'data', entity: 'json_operand_docs', target: 'data' },
            where: [{ column: 'label', op: 'eq', value: label }],
          })
          .all()
      ).map((row) => row.label);
    try {
      for (const label of ['digits', 'number', 'object', 'deep', 'null']) {
        expect(await alike(label)).toEqual([label]);
      }
      expect(warn.mock.calls).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });

  test('a string that is no JSON text is only itself, and says nothing', async () => {
    const warn = spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      expect(await labels('data', 'eq', 'draft')).toEqual(['text']);
      expect(await labels('data', 'eq', '{"a":')).toEqual([]);
      expect(warn.mock.calls).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });

  test('a delete by JSON text of a NUL is refused, and the row holding that very text stays', async () => {
    const row = { id: idOf(90), label: 'escape', data: NUL_TEXT, note: null };
    await db.docs.insert(row);
    try {
      const refusal = await db.docs
        .andWhere('data', 'eq', NUL_TEXT)
        .deleteAll()
        .catch((error: unknown) => (error as EntityError).code);
      expect(refusal).toBe('X_INVARIANT_VIOLATED');
      expect(await db.docs.where({ label: 'escape' }).count()).toBe(1);
    } finally {
      await db.docs.where({ label: 'escape' }).deleteAll();
    }
  });

  test('an operand is asked for its JSON once: what was judged is what is compared', async () => {
    const turning = (...answers: readonly unknown[]) => {
      let asked = 0;
      return {
        toJSON: () => {
          asked += 1;
          return answers[Math.min(asked, answers.length) - 1];
        },
      };
    };
    const others = HELD.map(([label]) => label).filter((label) => label !== 'object');
    for (const then of [undefined, { a: 2 }, 5n]) {
      expect(await labels('data', 'neq', turning({ a: 1 }, then))).toEqual([...others].sort());
      expect(await labels('data', 'eq', turning({ a: 1 }, then))).toEqual(['object']);
      expect(await labels('data', 'in', [turning({ a: 1 }, then)])).toEqual(['object']);
      expect(await labels('data', 'contains', turning({ a: 1 }, then))).toEqual(['object']);
    }
  });

  test('a property that answers another value each time is read once, and that value is compared', async () => {
    const others = HELD.map(([label]) => label).filter((label) => label !== 'object');
    for (const op of ['eq', 'neq', 'in', 'contains'] as const) {
      for (const then of [() => 2, () => () => 1, () => expect.unreachable('read twice')]) {
        let reads = 0;
        const turning = {
          get a() {
            reads += 1;
            return reads === 1 ? 1 : then();
          },
        };
        const found = await labels('data', op, op === 'in' ? [turning] : turning);
        expect([op, found]).toEqual([op, op === 'neq' ? others.sort() : ['object']]);
        expect(reads).toBe(1);
      }
    }
  });

  test('a Map that says what its JSON is, is that value', async () => {
    const told = Object.assign(new Map([['a', 1]]), { toJSON: () => ({ a: 1 }) });
    expect(await labels('data', 'eq', told)).toEqual(['object']);
    expect(await labels('data', 'contains', told)).toEqual(['object']);
  });

  test('JSON null is asked for by `contained-by`, with no JSON text and with no notice', async () => {
    const warn = spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      expect(await labels('data', 'contained-by', null)).toEqual(['null']);
      expect(warn.mock.calls).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });

  /** What a notice prints, asked of the text it was printed for: `value` is what the caller passes now. */
  const printed = (fix: string, value: string): unknown =>
    (
      new Function('db', 'value', `return ${fix.replace('json_operand_docs', 'docs')}`) as (
        on: typeof db,
        value: string,
      ) => unknown
    )(db, value);

  test.each([
    'null',
    '{"a":1}',
    '[1, 2]',
    '5',
    '"5"',
    '"draft"',
    'true',
    '9007199254740992',
    '9007199254740993',
  ])(
    'what the notice prints for the text %p finds the rows the text found, under each operator',
    async (text) => {
      const warn = spyOn(logger, 'warn').mockImplementation(() => {});
      const fixOf = (): string =>
        ((warn.mock.calls.at(-1)?.[1] ?? { fix: '' }) as unknown as { readonly fix: string }).fix;
      try {
        for (const op of ['eq', 'neq'] as const) {
          resetJsonTextNotices();
          const found = await labels('data', op, text);
          const rows = await (printed(fixOf(), text) as typeof db.docs).all();
          expect([op, rows.map((row) => row.label).sort()]).toEqual([op, found]);
        }
        // One item of a list is replaced, and the others go on being asked for.
        resetJsonTextNotices();
        const found = await labels('data', 'in', [text, 0, 'draft']);
        expect(found).toContain('zero');
        expect(fixOf()).not.toContain('andWhere(');
        expect(await labels('data', 'in', [printed(fixOf(), text), 0, 'draft'])).toEqual(found);
      } finally {
        warn.mockRestore();
      }
    },
  );

  test('a notice names no value the caller asked for', async () => {
    const warn = spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      await labels('data', 'eq', '{"email":"ada@example.com"}');
      expect(JSON.stringify(warn.mock.calls)).not.toContain('ada');
      expect(warn.mock.calls).toHaveLength(1);
    } finally {
      warn.mockRestore();
    }
  });

  test('a key that is undefined is left out and said once per column, whatever the operator', async () => {
    const warn = spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      for (const op of ['contains', 'eq', 'neq', 'in', 'contained-by'] as const) {
        resetJsonTextNotices();
        warn.mockClear();
        const asked = (gone: object) => {
          const value = { a: 1, ...gone };
          return op === 'in' ? [value, 'draft'] : value;
        };
        const plain = await labels('data', op, asked({}));
        expect(warn.mock.calls).toEqual([]);
        for (let again = 0; again < 2; again += 1) {
          expect([op, await labels('data', op, asked({ secret: undefined }))]).toEqual([op, plain]);
        }
        // Inside another object as well, and a list beside it is read as before.
        await labels('data', op, op === 'in' ? [{ b: { c: undefined } }] : { b: { c: undefined } });
        expect(warn.mock.calls.map(([message]) => message)).toEqual(['entity.json.unset_key']);
        const said = warn.mock.calls[0]?.[1] as unknown as { readonly fix: string };
        expect(said).toMatchObject({ column: 'json_operand_docs.data' });
        expect(said.fix).toStartWith(`db.json_operand_docs.andWhere('data', '${op}', `);
        expect(JSON.stringify(said)).not.toContain('secret');
      }
    } finally {
      warn.mockRestore();
    }
  });

  test('a filtered write is refused when no key of its operand is left, and a read is not', async () => {
    const warn = spyOn(logger, 'warn').mockImplementation(() => {});
    const every = await db.docs.count();
    const none = { kind: undefined, tag: undefined };
    const lost: readonly (readonly [string, unknown])[] = [
      ['every key', none],
      ['what a toJSON answers', { toJSON: () => none }],
    ];
    const hop = (value: unknown) =>
      ({
        via: { column: 'data', entity: 'json_operand_docs', target: 'data' },
        where: [{ column: 'data', op: 'contains', value }],
      }) as const;
    try {
      expect(await labels('data', 'contains', none)).toEqual(await labels('data', 'contains', {}));
      for (const [name, value] of lost) {
        const chains = [
          db.docs.andWhere('data', 'contains', value),
          db.docs.andWhere('data', 'neq', value),
          db.docs.where({ label: 'object' }).andWhere('data', 'contains', value),
          db.docs.andWhereNode({
            or: [
              { column: 'label', op: 'eq', value: 'nobody' },
              { column: 'data', op: 'contains', value },
            ],
          }),
          db.docs.andWhereNode(hop(value)),
        ];
        for (const [at, chain] of chains.entries()) {
          for (const send of [() => chain.deleteAll(), () => chain.updateAll({ label: 'lost' })]) {
            const code = await send().catch((error: unknown) => (error as EntityError).code);
            expect([name, at, code]).toEqual([name, at, 'X_WRITE_UNFILTERED']);
          }
        }
      }
      expect(await db.docs.where({ label: 'lost' }).count()).toBe(0);
      expect(await db.docs.count()).toBe(every);
      // One key is left, so the write is bounded by it; and `{}` is what somebody wrote.
      const one = db.docs.andWhere('data', 'contains', { a: 'nobody', tag: undefined });
      expect(await one.deleteAll()).toBe(0);
      const named = db.docs.where({ label: 'nobody' }).andWhere('data', 'contains', {});
      expect(await named.deleteAll()).toBe(0);
      // Fewer rows, and no more: `{}` alone is in `{}`, and equal to it.
      for (const op of ['eq', 'contained-by'] as const) {
        expect(await labels('data', op, none)).toEqual(['empty']);
      }
    } finally {
      warn.mockRestore();
    }
  });

  test('the operand a filtered write is judged by is the one it binds: a toJSON is asked once', async () => {
    const warn = spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      for (const op of ['contains', 'neq'] as const) {
        for (const first of [{ a: 'nobody' }, 'nobody', null, 7]) {
          let asked = 0;
          const turning = {
            toJSON: () => {
              asked += 1;
              return asked === 1 ? first : { gone: undefined };
            },
          };
          const chain = db.docs.where({ label: 'nobody' }).andWhere('data', op, turning);
          expect(await chain.deleteAll()).toBe(0);
          expect([op, first, asked]).toEqual([op, first, 1]);
        }
      }
    } finally {
      warn.mockRestore();
    }
  });

  test('a filtered write by `neq` excepts what the toJSON of its operand says, a string and null too', async () => {
    const warn = spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      for (const [says, label] of [
        ['5', 'digits'],
        [null, 'null'],
        [{ a: 1 }, 'object'],
        [5, 'number'],
      ] as const) {
        const other = db.docs.where({ label }).andWhere('data', 'neq', { toJSON: () => says });
        expect([label, await other.updateAll({ label: 'moved' })]).toEqual([label, 0]);
      }
      expect(warn.mock.calls).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });

  const cycle: Record<string, unknown> = {};
  cycle['self'] = cycle;
  test.each([
    ['a bigint', 5n],
    ['a bigint inside', { a: 5n }],
    // It would be read back as the number before it, which is another row's.
    ['raw JSON of a number JS rounds', rawJSON('9007199254740993')],
    ['raw JSON of one inside', { a: [rawJSON('0.10000000000000000001')] }],
    ['raw JSON past every JS number', rawJSON('1e400')],
    ['raw JSON of a NUL', { a: rawJSON(NUL_TEXT) }],
    ['raw JSON under a key with a NUL', { 'a\u0000': rawJSON('1') }],
    ['a function', () => 1],
    // `JSON.stringify` drops each of these, or writes `null` or `{}` for it, without a word.
    ['a function inside', { a: () => 1 }],
    ['a symbol inside', { a: Symbol('x') }],
    ['a value whose toJSON answers nothing', { a: { toJSON: () => undefined } }],
    ['no number', { a: Number.NaN }],
    ['no finite number', [Number.POSITIVE_INFINITY]],
    ['an item nobody set', [undefined]],
    [
      'a getter that answers nothing',
      Object.defineProperty({ a: 1 }, 'b', { enumerable: true, get: () => undefined }),
    ],
    ['a hole', Object.assign([], { length: 1 })],
    ['a date that is none', { at: new Date(Number.NaN) }],
    ['a Map', new Map([['a', 1]])],
    // Written as `{"b":2}` and as `{}`: another value than the Map, and one every object contains.
    ['a Map with a property of its own', Object.assign(new Map([['a', 1]]), { b: 2 })],
    ['a Map with a property nobody set', { a: Object.assign(new Map(), { b: undefined }) }],
    ['a Set with a property of its own', Object.assign(new Set([1]), { b: 2 })],
    ['a boxed NaN', { a: Object(Number.NaN) }],
    ['a boxed NUL', [Object('\u0000')]],
    ['a RegExp', { a: /x/ }],
    ['a Promise', { a: Promise.resolve(1) }],
    ['a Set inside', { a: new Set([1]) }],
    ['a cycle', cycle],
    ['a NUL', 'a\u0000b'],
    ['a NUL in a key', { 'a\u0000': 1 }],
    ['half an emoji', ['\ud83d']],
    // JSON text, of a value no `jsonb` holds. Read as the characters it is written with instead, a
    // delete reached the row that holds those.
    ['JSON text of a NUL', NUL_TEXT],
    ['JSON text of a NUL inside', `{"a":${NUL_TEXT}}`],
    ['JSON text of half an emoji', '"\\ud83d"'],
    // The last of a repeated key is the one that counts, and Postgres reads them all.
    ['JSON text of a NUL that a later key replaces', `{"a":${NUL_TEXT},"a":1}`],
    ['JSON text of a number too long that a later key replaces', '{"a":1e131072,"a":1}'],
    ['JSON text of a NUL in a key', '{"\\u0000":1}'],
    // One past what `numeric` holds, on either side of the point: `22003` there, no row in memory.
    ['JSON text of a number too long before its point', '1e131072'],
    ['JSON text of one too long after it', '[1e-16384]'],
  ])('%s is refused: no jsonb value holds it', async (_case, value) => {
    for (const op of ['eq', 'neq', 'in'] as const) {
      const refusal = (await labels('data', op, op === 'in' ? [value] : value).catch(
        (error: unknown) => error,
      )) as EntityError;
      expect(refusal.code).toBe('X_INVARIANT_VIOLATED');
      expect(refusal.fix).toContain(`.andWhere("data", '${op}'`);
    }
  });
});
