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
const breaking = (diff: ManifestDiff): readonly string[] =>
  diff.breaking.map((change) => `${change.path}: ${change.detail}`);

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
    expect(breaking(diffManifest(plain, rows))).toEqual([`actions.send.output: ${ENVELOPED}`]);
    expect(breaking(diffManifest(rows, plain))).toContain(`actions.send.output: ${BARE}`);
    expect(breaking(diffManifest(rows, rows))).toEqual([]);
  });

  // Two equal schemas: the fact beside them is all that tells.
  test('in place of a hand-written object with the same members, it is breaking', () => {
    const links = entity('answer_links', { columns: { id: uuid().primaryKey(), post: uuid() } });
    const same = answering(t.object({ id: t.uuid, post: t.uuid }));
    const row = answering(links.$schema);
    expect(row.actions[0]?.output).toEqual(same.actions[0]?.output as never);
    expect(breaking(diffManifest(same, row))).toEqual([`actions.send.output: ${ENVELOPED}`]);
  });

  test('a file from before the fact: a changed output that carries rows now stays breaking', () => {
    const plain = older(answering(t.object({ ok: t.boolean })));
    const rows = answering(t.object({ ok: t.boolean, post: posts.$schema }));
    expect(breaking(diffManifest(plain, rows))).toEqual([
      expect.stringContaining('actions.send.output: it carries entity rows, and the committed'),
    ]);
    // Nothing moved, or nothing that carries rows did: an upgrade alone is told nothing.
    expect(breaking(diffManifest(older(rows), rows))).toEqual([]);
    const more = answering(t.object({ ok: t.boolean, note: t.string.optional() }));
    expect(breaking(diffManifest(plain, more))).toEqual([]);
  });
});

describe('unit · what a read answers beside its schema', () => {
  const at = 'queries.feed.rows:';

  test('rows that become records, and back', () => {
    const plain = reading(t.object({ id: t.uuid }));
    const rows = reading(posts.$schema);
    expect([plain.queries[0]?.records, rows.queries[0]?.records]).toEqual([false, true]);
    expect(breaking(diffManifest(plain, rows))).toEqual([`${at} ${ENVELOPED}`]);
    expect(breaking(diffManifest(rows, plain))).toEqual([
      `${at} ${BARE}`,
      'queries.feed.rows.title: member removed',
    ]);
    expect(breaking(diffManifest(reading(undefined), rows))).toEqual([`${at} ${ENVELOPED}`]);
  });

  test('one row, where a list was', () => {
    const row = t.object({ id: t.uuid });
    expect(breaking(diffManifest(reading(row), reading(row, true)))).toEqual([
      `${at} the HTTP body is one row now, where it was a list`,
    ]);
    expect(breaking(diffManifest(reading(row, true), reading(row)))).toEqual([
      `${at} the HTTP body is a list now, where it was one row`,
    ]);
  });

  test('a text that becomes an instant, at depth', () => {
    const row = (at: AnySchema) => reading(t.object({ log: t.array(t.object({ at })).nullable() }));
    const change = 'queries.feed.rows.log[].at: type string -> date-time';
    expect(breaking(diffManifest(row(t.string), row(t.date)))).toEqual([change]);
    const both = reading(t.object({ log: t.array(t.object({ at: t.date })) }));
    expect(breaking(diffManifest(row(t.string), reading(t.object({}))))).toEqual([
      'queries.feed.rows.log: member removed',
    ]);
    expect(breaking(diffManifest(row(t.string), both))).toEqual([change]);
  });

  test('an instant retyped is told once', () => {
    const row = (at: AnySchema) => reading(t.object({ at }));
    const change = (words: string): string => `queries.feed.rows.at: type ${words}`;
    expect(breaking(diffManifest(row(t.date), row(t.number)))).toEqual([
      change('date-time -> number'),
    ]);
    expect(breaking(diffManifest(row(t.date.nullable()), row(t.number)))).toEqual([
      change('null | date-time -> number'),
    ]);
    // A null and a `Date` where the text was: one member, and one change of its types.
    expect(breaking(diffManifest(row(t.string), row(t.date.nullable())))).toEqual([
      change('string -> null | date-time'),
    ]);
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
      expect(breaking(diffManifest(log(was), log(now)))).toEqual([change]);
    }
    // A bound there is a promise nothing keeps for a row, as it is on any other member.
    const [short, long] = [log(t.string.max(9)), log(t.string.max(99))];
    expect(breaking(diffManifest(short, long))).toEqual([]);
    // A member may be NAMED as the keyword is, and leaves as one.
    const named = reading(t.object({ additionalProperties: t.string }));
    expect(breaking(diffManifest(named, reading(t.object({}))))).toEqual([
      'queries.feed.rows.additionalProperties: member removed',
    ]);
  });

  test('a file from before these facts says nothing of them', () => {
    const log = (of: AnySchema) => t.object({ log: t.record(of) });
    const before = older(reading(t.object({ at: t.string, held: log(t.string) })));
    const after = reading(t.object({ at: t.date, held: log(t.date), post: posts.$schema }), true);
    expect(breaking(diffManifest(before, after))).toEqual([]);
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
