// What an answer is on the wire beyond its schema: the entity rows that turn a body into
// `{ data, records }`, one row or a list of them, and which of a row's texts are instants. Built
// from real declarations, so the fact `sources.ts` writes and the verdict on it are one test.

import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { action, resetActions } from '@ultimat3/action';
import { registerAction } from '@ultimat3/action/loader';
import { isJsonObject } from '@ultimat3/core';
import { clearRegistry as clearEntities, entity, text, uuid } from '@ultimat3/entity';
import { allow } from '@ultimat3/policy';
import { from, getQuery, query, resetQueries } from '@ultimat3/query';
import { registerQuery } from '@ultimat3/query/loader';
import { type AnySchema, type StandardSchemaV1, t, toWireOutputSchema } from '@ultimat3/schema';
import { buildManifest } from './build';
import type { ManifestDiff } from './diff';
import { diffManifest } from './diff';
import type { Manifest } from './schema';
import { withoutInstants } from './schema-answer';
import { frameworkSources } from './sources';

let posts: ReturnType<typeof declared>;
const declared = () =>
  entity('answer_posts', { columns: { id: uuid().primaryKey(), title: text() } });
const clear = (): void => {
  resetActions();
  resetQueries();
  clearEntities();
};
beforeEach(() => {
  clear();
  posts = declared();
});
afterAll(clear);

const manifest = (): Manifest =>
  buildManifest(frameworkSources({ app: { name: 'acme', version: '1.0.0' } }));
const answering = (output: AnySchema): Manifest => {
  resetActions();
  const send = action({ input: t.object({}), output, policy: allow('any'), handle: () => ({}) });
  registerAction('send', send);
  return manifest();
};
const reading = <TRow extends object>(
  rows?: StandardSchemaV1<unknown, TRow>,
  single = false,
): Manifest => {
  resetQueries();
  registerQuery(
    'feed',
    query({
      input: t.object({}),
      ...(rows === undefined ? {} : { rows }),
      ...(single ? { single: true as const } : {}),
      policy: allow('any'),
      sql: () => from<TRow>('answer_posts', []),
    }),
  );
  return manifest();
};
/** As 33.2.0 wrote it, before any of these facts: a row as its published structure, no more. */
const older = (now: Manifest): Manifest => ({
  ...now,
  actions: now.actions.map(({ records: _records, ...fact }) => fact),
  queries: now.queries.map(({ records: _records, single: _single, rows: _rows, ...fact }) => {
    const rows = toWireOutputSchema(getQuery(fact.name)?.rows);
    return rows === undefined ? fact : { ...fact, rows: JSON.parse(JSON.stringify(rows)) };
  }),
});
const told = (diff: ManifestDiff) => ({
  breaking: diff.breaking.map((change) => `${change.path}: ${change.detail}`),
  deferred: (diff.deferred ?? []).map((change) => `${change.path}: ${change.detail}`),
});

const ENVELOPED =
  'the HTTP body is { data, records } now, where it was the answer itself: an entity row is in it';
const BARE =
  'the HTTP body is the answer itself now, where it was { data, records }: no entity row is left in it';

describe('unit · an entity row moves an action body under `data`', () => {
  test('gained beside the other members, it is breaking, and so is losing it', () => {
    const plain = answering(t.object({ ok: t.boolean }));
    const rows = answering(t.object({ ok: t.boolean, post: posts.$schema }));
    expect(plain.actions[0]?.records).toBe(false);
    expect(rows.actions[0]?.records).toBe(true);
    expect(told(diffManifest(plain, rows)).breaking).toEqual([`actions.send.output: ${ENVELOPED}`]);
    expect(told(diffManifest(rows, plain)).breaking).toContain(`actions.send.output: ${BARE}`);
    expect(told(diffManifest(rows, rows))).toEqual({ breaking: [], deferred: [] });
  });

  // 33.2.0 saw two equal schemas and said nothing, so this one waits for the next major.
  test('in place of a hand-written object with the same members: told, and not refused yet', () => {
    const links = entity('answer_links', { columns: { id: uuid().primaryKey(), post: uuid() } });
    const same = answering(t.object({ id: t.uuid, post: t.uuid }));
    const row = answering(links.$schema);
    expect(row.actions[0]?.output).toEqual(same.actions[0]?.output as never);
    expect(told(diffManifest(same, row))).toEqual({
      breaking: [],
      deferred: [`actions.send.output: ${ENVELOPED}`],
    });
  });

  test('a file from before the fact: a changed output that carries rows now stays breaking', () => {
    const plain = older(answering(t.object({ ok: t.boolean })));
    const rows = answering(t.object({ ok: t.boolean, post: posts.$schema }));
    expect(told(diffManifest(plain, rows)).breaking).toEqual([
      expect.stringContaining('actions.send.output: it carries entity rows, and the committed'),
    ]);
    // Nothing moved, or nothing that carries rows did: an upgrade alone is told nothing.
    expect(told(diffManifest(older(rows), rows))).toEqual({ breaking: [], deferred: [] });
    const more = answering(t.object({ ok: t.boolean, note: t.string.optional() }));
    expect(told(diffManifest(plain, more))).toEqual({ breaking: [], deferred: [] });
  });
});

describe('unit · what a read answers, told on 33.x and breaking from the next major', () => {
  const at = 'queries.feed.rows:';

  test('rows that become records, and back', () => {
    const plain = reading(t.object({ id: t.uuid }));
    const rows = reading(posts.$schema);
    expect([plain.queries[0]?.records, rows.queries[0]?.records]).toEqual([false, true]);
    expect(told(diffManifest(plain, rows))).toEqual({
      breaking: [],
      deferred: [`${at} ${ENVELOPED}`],
    });
    expect(told(diffManifest(rows, plain)).deferred).toEqual([`${at} ${BARE}`]);
    expect(told(diffManifest(reading(undefined), rows)).deferred).toEqual([`${at} ${ENVELOPED}`]);
  });

  test('one row, where a list was', () => {
    const row = t.object({ id: t.uuid });
    expect(told(diffManifest(reading(row), reading(row, true))).deferred).toEqual([
      `${at} the HTTP body is one row now, where it was a list`,
    ]);
    expect(told(diffManifest(reading(row, true), reading(row))).deferred).toEqual([
      `${at} the HTTP body is a list now, where it was one row`,
    ]);
  });

  test('a text that becomes an instant, at depth', () => {
    const row = (at: AnySchema) => reading(t.object({ log: t.array(t.object({ at })).nullable() }));
    const change = 'queries.feed.rows.log[].at: type string -> date-time';
    expect(told(diffManifest(row(t.string), row(t.date)))).toEqual({
      breaking: [],
      deferred: [change],
    });
    // Beside a break 33.2.0 did refuse, each is told as what it is.
    const both = reading(t.object({ log: t.array(t.object({ at: t.date })) }));
    expect(told(diffManifest(row(t.string), reading(t.object({})))).breaking).toEqual([
      'queries.feed.rows.log: member removed',
    ]);
    expect(told(diffManifest(row(t.string), both)).deferred).toEqual([change]);
  });

  test('an instant retyped is the break it always was, told once', () => {
    const row = (at: AnySchema) => reading(t.object({ at }));
    const change = (words: string): string => `queries.feed.rows.at: type ${words}`;
    expect(told(diffManifest(row(t.date), row(t.number)))).toEqual({
      breaking: [change('string -> number')],
      deferred: [],
    });
    expect(told(diffManifest(row(t.date.nullable()), row(t.number)))).toEqual({
      breaking: [change('string | null -> number')],
      deferred: [],
    });
    // Two changes at one member are two: a null, and a `Date` where the text was.
    expect(told(diffManifest(row(t.string), row(t.date.nullable())))).toEqual({
      breaking: ['queries.feed.rows.at: null added'],
      deferred: [change('string -> null | date-time')],
    });
  });

  // The published structure of a record is an object and no more, so what it holds was seen nowhere.
  test('what a record holds, retyped at any depth', () => {
    const log = (of: AnySchema) => reading(t.object({ log: t.record(of) }));
    const at = 'queries.feed.rows.log.*';
    const cases: [AnySchema, AnySchema, string][] = [
      [t.string, t.date, `${at}: type string -> date-time`],
      [t.date, t.string, `${at}: type date-time -> string`],
      [t.string, t.number, `${at}: type string -> number`],
      [
        t.object({ on: t.array(t.string) }),
        t.object({ on: t.array(t.date) }),
        `${at}.on[]: type string -> date-time`,
      ],
      [t.record(t.string), t.record(t.date), `${at}.*: type string -> date-time`],
    ];
    for (const [was, now, change] of cases) {
      expect(told(diffManifest(log(was), log(now)))).toEqual({ breaking: [], deferred: [change] });
    }
    // A bound there is a promise nothing keeps for a row, as it is on any other member.
    const [short, long] = [log(t.string.max(9)), log(t.string.max(99))];
    expect(told(diffManifest(short, long))).toEqual({ breaking: [], deferred: [] });
    // A member may be NAMED as the keyword is, and leaves as one.
    const named = reading(t.object({ additionalProperties: t.string }));
    expect(told(diffManifest(named, reading(t.object({})))).breaking).toEqual([
      'queries.feed.rows.additionalProperties: member removed',
    ]);
  });

  test('a file from before these facts says nothing of them', () => {
    const log = (of: AnySchema) => t.object({ log: t.record(of) });
    const before = older(reading(t.object({ at: t.string, held: log(t.string) })));
    const after = reading(t.object({ at: t.date, held: log(t.date), post: posts.$schema }), true);
    expect(told(diffManifest(before, after))).toEqual({ breaking: [], deferred: [] });
  });
});

describe('unit · a row in the file: its published structure, and what its client reads beside it', () => {
  const every = {
    id: t.uuid,
    slug: t.string.pattern(/^[a-z]+$/i).max(40),
    price: t.money.nullable(),
    size: t.number.int().min(1).default(20).describe('how many'),
    at: t.date.nullable().optional(),
    tags: t.array(t.enum(['new', 'hot']), { max: 5 }),
    due: t.string.refine({ name: 'long', message: 'is long', check: (value) => value.length > 9 }),
    pay: t.discriminatedUnion(
      'kind',
      t.object({ kind: t.literal('card'), on: t.date }),
      t.object({ kind: t.literal('iban'), bank: t.string.optional() }),
    ),
  };
  const structure = (rows: AnySchema): unknown =>
    JSON.parse(JSON.stringify(toWireOutputSchema(rows)));

  // Taking them off gives the file 33.2.0 wrote, or an upgrade alone is drift. And one list of
  // keywords says what a structure is in each of two packages: here they are held to agree.
  test('both taken off, it is the structure alone, and so is what a record holds', () => {
    const row = t.object({ ...every, log: t.record(t.object(every)) });
    const rows = reading(row).queries[0]?.rows;
    expect(JSON.stringify(rows).match(/date-time/g)).toHaveLength(4);
    expect(withoutInstants(rows)).toEqual(structure(row));
    const log = isJsonObject(rows) && isJsonObject(rows['properties']) && rows['properties']['log'];
    const held = isJsonObject(log) ? log['additionalProperties'] : undefined;
    expect(withoutInstants(held)).toEqual(structure(t.object(every)));
  });
});
