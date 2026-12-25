// What a changed JSON Schema means to whoever sends it (an input) or reads it (an output): each
// at the member it is about. `diff-schema-rules.test.ts` has the keywords one by one, and
// `diff-schema-proof.test.ts` holds the same verdicts against real values.

import { describe, expect, test } from 'bun:test';
import { t, toJsonSchema } from '@ultimat3/schema';
import { diffManifest } from './diff';
import type { ChangeKind } from './diff-change';
import { fixtureAction, fixtureManifest } from './diff-fixture';
import { diffInput, diffPayload } from './diff-input';
import { diffOutput } from './diff-rows';
import { input, NULL, nullable, object, output, STRING, told } from './diff-schema-fixture';
import type { JsonValue } from './schema';

describe('unit · the issue: an action output', () => {
  const INVITE = object({ id: STRING, email: STRING }, ['id', 'email']) as unknown as JsonValue;
  const outputs = (after: unknown) => {
    const base = fixtureAction('invite', 'team:invite');
    return told(
      diffManifest(
        fixtureManifest({ actions: [{ ...base, output: INVITE }] }),
        fixtureManifest({ actions: [{ ...base, output: after as JsonValue }] }),
      ).changes.filter((change) => change.path.startsWith('actions.invite.output')),
    );
  };

  test('`required` written in another order is no change', () => {
    expect(outputs(object({ email: STRING, id: STRING }, ['email', 'id']))).toEqual([]);
  });

  test('a member added is additive, required or not', () => {
    const extra = { id: STRING, email: STRING, note: STRING };
    for (const required of [
      ['id', 'email'],
      ['id', 'email', 'note'],
    ]) {
      expect(outputs(object(extra, required))).toEqual([
        ['additive', 'actions.invite.output.note', 'member added'],
      ]);
    }
  });

  test('a member removed, retyped or no longer required is breaking, and named', () => {
    expect(outputs(object({ id: STRING }, ['id']))).toEqual([
      ['breaking', 'actions.invite.output.email', 'member removed'],
    ]);
    expect(outputs(object({ id: { type: 'integer' }, email: STRING }, ['id', 'email']))).toEqual([
      ['breaking', 'actions.invite.output.id', 'type string -> integer'],
    ]);
    expect(outputs(object({ id: STRING, email: STRING }, ['id']))).toEqual([
      ['breaking', 'actions.invite.output.email', 'member no longer required'],
    ]);
  });
});

describe('unit · an input names the member that changed', () => {
  const BANK = object({ bank: STRING, reference: STRING }, ['bank']);

  test('a newly required member says so, whether it is new or was optional', () => {
    expect(input(BANK, object({ bank: STRING, reference: STRING }, ['reference', 'bank']))).toEqual(
      [['breaking', 'input.reference', 'member now required']],
    );
    expect(
      input(BANK, object({ bank: STRING, reference: STRING, iban: STRING }, ['bank', 'iban'])),
    ).toEqual([['breaking', 'input.iban', 'required member added']]);
  });

  test('at depth: inside an object, a list, a nullable object, a record', () => {
    const loose = object({ sku: STRING, qty: { type: 'integer' } }, ['sku']);
    const strict = object({ sku: STRING, qty: { type: 'integer' } }, ['qty', 'sku']);
    const wrapped: [string, (inner: unknown) => unknown][] = [
      ['input.line.qty', (inner) => object({ line: inner }, ['line'])],
      ['input.lines[].qty', (inner) => object({ lines: { type: 'array', items: inner } })],
      ['input.line.qty', (inner) => object({ line: nullable(inner) })],
      ['input.*.qty', (inner) => ({ type: 'object', additionalProperties: inner })],
    ];
    for (const [path, wrap] of wrapped) {
      expect(input(wrap(loose), wrap(strict))).toEqual([['breaking', path, 'member now required']]);
      expect(input(wrap(strict), wrap(loose))).toEqual([
        ['additive', path, 'member no longer required'],
      ]);
      const reordered = object({ qty: { type: 'integer' }, sku: STRING }, ['sku', 'qty']);
      expect(input(wrap(strict), wrap(reordered))).toEqual([]);
      expect(output(wrap(strict), wrap(reordered))).toEqual([]);
    }
  });

  test('a job adds whose payload it is to a break, and to nothing else', () => {
    expect(told(diffPayload('input', BANK, object({ bank: STRING }, ['bank'])))).toEqual([
      ['breaking', 'input.reference', 'member removed; a queued payload was written before'],
    ]);
    const wider = object({ bank: STRING, reference: STRING, memo: STRING }, ['bank']);
    expect(told(diffPayload('input', BANK, wider))).toEqual([
      ['additive', 'input.memo', 'member added'],
    ]);
  });
});

// The hand-written schemas above say what a rule does; these are what a manifest really holds, the
// `$schema` line and every keyword of `t` included. Replaying the tracked apps' history found that
// line first: each real change was "not judged" while every other test here was green.
describe('unit · schemas as the framework writes them', () => {
  const every = {
    id: t.uuid,
    slug: t.string.pattern(/^[a-z]+$/i).max(40),
    price: t.money,
    size: t.number.int().min(1).default(20),
    at: t.date.nullable(),
    tags: t.array(t.enum(['new', 'hot']), { max: 5 }),
    extra: t.record(t.json()),
    due: t.string.refine({
      name: 'future',
      message: 'is in the future',
      check: (value) => value > '2',
    }),
    pay: t.discriminatedUnion(
      'kind',
      t.object({ kind: t.literal('card'), last4: t.string }),
      t.object({ kind: t.literal('iban'), bank: t.string.optional() }),
    ),
  };

  test('one more member is one additive change, in both directions', () => {
    const [before, after] = [
      toJsonSchema(t.object(every)),
      toJsonSchema(t.object({ ...every, note: t.string.optional() })),
    ];
    expect(before.$schema).toBeString();
    expect(input(before, after)).toEqual([['additive', 'input.note', 'member added']]);
    expect(output(before, after)).toEqual([['additive', 'output.note', 'member added']]);
  });

  test('every kind of schema can be judged: one member of each, moved by hand', () => {
    const moved = {
      id: t.string,
      slug: t.string.pattern(/^[a-z]+$/i).max(60),
      price: t.money.nullable(),
      size: t.number.min(1).default(20),
      at: t.date.nullable().optional(),
      tags: t.array(t.enum(['hot', 'new', 'old']), { max: 9 }),
      extra: t.record(t.json()).nullable(),
      due: t.string,
      pay: t.discriminatedUnion(
        'kind',
        t.object({ kind: t.literal('iban'), bank: t.string.optional() }),
        t.object({ kind: t.literal('card'), last4: t.string.optional() }),
      ),
    };
    const [before, after] = [toJsonSchema(t.object(every)), toJsonSchema(t.object(moved))];
    expect(input(before, after)).toEqual([
      ['additive', 'input.id', 'format "uuid" removed'],
      ['additive', 'input.slug', 'maxLength 40 -> 60'],
      ['additive', 'input.price', 'null added'],
      ['additive', 'input.size', 'type integer -> number'],
      ['additive', 'input.tags', 'maxItems 5 -> 9'],
      ['additive', 'input.tags[]', 'value added: "old"'],
      ['additive', 'input.extra', 'null added'],
      ['additive', 'input.due', 'rule removed: "is in the future"'],
      ['additive', 'input.pay[kind=card].last4', 'member no longer required'],
      ['additive', 'input.at', 'member no longer required'],
    ]);
    // The same ten the other way round for a reader.
    expect(output(before, after)).toEqual(
      input(before, after).map(([, path, detail]) => [
        'breaking',
        path.replace('input', 'output'),
        detail,
      ]),
    );
  });

  test('a format loosened to any text takes everything it took', () => {
    const { uuid, email, url, date, timezone, locale, slug, cursor } = t;
    for (const format of [uuid, email, url, date, timezone, locale, slug, cursor]) {
      const [before, after] = [toJsonSchema(format), toJsonSchema(t.string)];
      expect(new Set(input(before, after).map(([kind]) => kind))).toEqual(new Set(['additive']));
      // An instant is a `Date` to its reader (`diff-schema-reading.test.ts`), and no narrower text.
      const narrower = format === date ? 'breaking' : 'additive';
      expect(new Set(output(after, before).map(([kind]) => kind))).toEqual(new Set([narrower]));
      expect(input(after, before).map(([kind]) => kind)).toContain('breaking');
    }
  });

  test('another dialect is not judged: every keyword is read in it', () => {
    const schema = t.object({ id: t.string });
    expect(
      input(toJsonSchema(schema), toJsonSchema(schema, { dialect: 'draft-07', title: 'x' })),
    ).toEqual([['breaking', 'input', '`$schema` changed; not judged, so counted as breaking']]);
  });
});

describe('unit · what cannot be judged stays breaking, and says what it was', () => {
  const NOT_JUDGED = 'not judged, so counted as breaking';

  test.each([
    ['pattern', { ...STRING, pattern: '^a' }, { ...STRING, pattern: '^[ab]' }],
    ['oneOf', { oneOf: [{ enum: ['a'] }, NULL] }, { oneOf: [{ enum: ['a', 'b'] }, NULL] }],
    ['not', { not: { enum: ['a'] } }, { not: { enum: ['a', 'b'] } }],
    ['multipleOf', { type: 'number', multipleOf: 4 }, { type: 'number', multipleOf: 2 }],
    [
      '$ref',
      { $ref: '#/$defs/a', $defs: { a: STRING } },
      { $ref: '#/$defs/a', $defs: { a: NULL } },
    ],
  ])('%s', (keyword, before, after) => {
    const wrap = (schema: unknown) => (keyword === '$ref' ? schema : object({ x: schema }, ['x']));
    const at = keyword === '$ref' ? 'p' : 'p.x';
    const change = {
      kind: 'breaking' as const,
      path: at,
      detail: `\`${keyword}\` changed; ${NOT_JUDGED}`,
    };
    expect(diffInput('p', wrap(before), wrap(after))).toEqual([change]);
    expect(diffOutput('p', wrap(before), wrap(after))).toEqual([change]);
  });

  test('a rule is code: a new one may refuse, a dropped one may let through', () => {
    const rule = { ...STRING, 'x-ultimate-refinements': [{ name: 'r', message: 'ends before' }] };
    expect(input(STRING, rule)).toEqual([['breaking', 'input', 'rule added: "ends before"']]);
    expect(input(rule, STRING)).toEqual([['additive', 'input', 'rule removed: "ends before"']]);
    expect(output(rule, STRING)).toEqual([['breaking', 'output', 'rule removed: "ends before"']]);
    // Its name is its identity, so other words are the same rule, saying something else.
    const reworded = { ...STRING, 'x-ultimate-refinements': [{ name: 'r', message: 'ends at' }] };
    const change: [ChangeKind, string, string] = [
      'breaking',
      'p',
      'rule "r" changed; not judged, so counted as breaking',
    ];
    expect(told(diffInput('p', rule, reworded))).toEqual([change]);
    expect(told(diffOutput('p', rule, reworded))).toEqual([change]);
  });

  test('a changed default: an input that is left out means another value now', () => {
    const page = (value?: number) =>
      object({ size: { type: 'integer', ...(value === undefined ? {} : { default: value }) } });
    expect(input(page(10), page(50))).toEqual([
      [
        'breaking',
        'input.size',
        'default 10 -> 50; a caller that leaves it out gets another value',
      ],
    ]);
    // Nobody could leave it out, so nobody's request changed meaning.
    const owed = object({ size: { type: 'integer' } }, ['size']);
    expect(diffInput('p', owed, page(50)).map((change) => change.kind)).not.toContain('breaking');
    expect(output(page(10), page(50))).toEqual([['internal', 'output.size', 'default changed']]);
  });

  test('a keyword nobody reads is not accused for what moved beside it', () => {
    const even = { type: 'number', multipleOf: 2 };
    expect(output(even, { ...even, description: 'even' })).toEqual([
      ['internal', 'output', 'description changed'],
    ]);
    expect(output(even, { ...even, maximum: 9 })).toEqual([
      ['breaking', 'output', `a schema with \`multipleOf\` changed; ${NOT_JUDGED}`],
    ]);
  });

  test('a member named `$ref`, or a value holding one, refers to nothing', () => {
    const refs = { a: { default: { $ref: '#' } }, $ref: STRING };
    expect(input(object(refs), object({ ...refs, b: STRING }))).toEqual([
      ['additive', 'input.b', 'member added'],
    ]);
  });

  test('prose is internal in both directions', () => {
    const before = object({ a: STRING });
    const after = { ...object({ a: { ...STRING, description: 'the a' } }), title: 'T' };
    const changes = [
      ['internal', 'title changed'],
      ['internal', 'description changed'],
    ];
    expect(input(before, after).map(([kind, , detail]) => [kind, detail])).toEqual(changes);
    expect(output(before, after).map(([kind, , detail]) => [kind, detail])).toEqual(changes);
  });
});

describe('unit · an object that takes undeclared members', () => {
  const open = (properties: Record<string, unknown>) => ({ type: 'object', properties });

  test('declaring one can refuse what it took; removing one refuses nothing', () => {
    expect(input(open({}), open({ a: STRING })).map(([kind]) => kind)).toEqual(['breaking']);
    expect(input(open({ a: STRING }), open({})).map(([kind]) => kind)).toEqual(['additive']);
    expect(output(open({}), open({ a: STRING }))).toEqual([
      ['additive', 'output.a', 'member added'],
    ]);
    expect(output(open({ a: STRING }), open({}))).toEqual([
      ['breaking', 'output.a', 'member removed'],
    ]);
  });

  // The generated proof found this one: `required` names members, declared or not.
  test('a promise about a member nobody declares is still a promise', () => {
    const owed = { type: 'object', required: ['a'] };
    const free = open({ a: STRING });
    expect(input(free, owed)).toContainEqual(['breaking', 'input.a', 'member now required']);
    expect(output(owed, free)).toContainEqual([
      'breaking',
      'output.a',
      'member no longer required',
    ]);
  });

  test('a member under a record has to fit what the record held', () => {
    const record = { type: 'object', additionalProperties: STRING };
    const mixed = { ...record, properties: { a: { type: 'integer' } } };
    expect(output(record, mixed).map(([kind, path]) => [kind, path])).toEqual([
      ['breaking', 'output.a'],
    ]);
    // A sender's `a: 1` falls under the record's rule once nothing is said of `a`.
    expect(input(mixed, record)).toEqual([['breaking', 'input.a', 'member removed']]);
  });
});
