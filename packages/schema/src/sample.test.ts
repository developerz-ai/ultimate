// The property that matters is not which value comes out, it is that the schema ACCEPTS it —
// so every case parses the sample back through the schema that produced it. Moved here from
// `@ultimat3/action`'s `sample-input.test.ts` with the walker; the goldens below pin the move.

import { describe, expect, test } from 'bun:test';
import type { AnySchema } from './builder';
import { nodeToJsonSchema } from './json-schema';
import type { SchemaNode } from './node';
import { arbitrary, describeSampleGap, SAMPLE_ITEMS_MAX, sampleGaps, sampleInput } from './sample';
import { SAMPLE_FIXTURES } from './sample-fixture';
import { t } from './t';

const accepts = (schema: AnySchema): boolean =>
  schema.safeParse(sampleInput(schema)).issues === undefined;

describe('sampleInput', () => {
  test('every t member accepts its own sample', () => {
    const rejected = (
      [
        ['string', t.string],
        ['number', t.number],
        ['boolean', t.boolean],
        ['uuid', t.uuid],
        ['email', t.email],
        ['url', t.url],
        ['date', t.date],
        ['money', t.money],
        ['timezone', t.timezone],
        ['locale', t.locale],
        ['slug', t.slug],
        ['cursor', t.cursor],
      ] as const
    )
      .filter(([, schema]) => !accepts(schema))
      .map(([label]) => label);
    // Named, not counted: a failure has to say WHICH format lost its sample.
    expect(rejected).toEqual([]);
  });

  test('an object sample carries every required key and no optional one', () => {
    const schema = t.object({
      postId: t.uuid,
      orgId: t.uuid,
      notify: t.boolean.default(true),
      note: t.string.optional(),
    });
    expect(sampleInput(schema)).toEqual({
      postId: '00000000-0000-4000-8000-000000000000',
      orgId: '00000000-0000-4000-8000-000000000000',
    });
    expect(accepts(schema)).toBe(true);
  });

  test('a nested object is sampled all the way down', () => {
    const schema = t.object({ author: t.object({ id: t.uuid, tags: t.array(t.string) }) });
    expect(sampleInput(schema)).toEqual({
      author: { id: '00000000-0000-4000-8000-000000000000', tags: [] },
    });
  });

  test('a nullable field samples as null — the smallest value it accepts', () => {
    const schema = t.object({ cover: t.nullable(t.url) });
    expect(sampleInput(schema)).toEqual({ cover: null });
    expect(accepts(schema)).toBe(true);
  });

  test('string length bounds are honoured in both directions', () => {
    expect(sampleInput(t.string.min(20))).toBe('samplexxxxxxxxxxxxxx');
    expect(sampleInput(t.string.max(3))).toBe('sam');
    expect(accepts(t.string.min(20))).toBe(true);
    expect(accepts(t.string.max(3))).toBe(true);
  });

  test('number bounds are honoured, and an integer stays an integer', () => {
    expect(sampleInput(t.number)).toBe(0);
    expect(sampleInput(t.number.min(7))).toBe(7);
    expect(sampleInput(t.number.max(-3))).toBe(-3);
    expect(sampleInput(t.number.int().min(0.5))).toBe(1);
    expect(sampleInput(t.number.int().max(-3.5))).toBe(-4);
    expect(accepts(t.number.int().max(-3.5))).toBe(true);
  });

  test('enum, literal, array, record and union sample from their own declaration', () => {
    expect(sampleInput(t.enumerated('draft', 'published'))).toBe('draft');
    expect(sampleInput(t.literal(7))).toBe(7);
    expect(sampleInput(t.array(t.uuid))).toEqual([]);
    expect(sampleInput(t.record(t.string))).toEqual({});
    expect(sampleInput(t.union(t.uuid, t.number))).toBe('00000000-0000-4000-8000-000000000000');
  });

  test('a bounded array samples its minimum count, so the sample passes its own schema', () => {
    const page = t.array(t.uuid, { min: 2, max: 5 });
    expect(sampleInput(page)).toEqual([
      '00000000-0000-4000-8000-000000000000',
      '00000000-0000-4000-8000-000000000000',
    ]);
    expect(accepts(page)).toBe(true);
  });

  test('money samples as minor units plus a currency, never a bare amount', () => {
    expect(sampleInput(t.money)).toEqual({ minor: 0, currency: 'USD' });
  });

  test('a schema the provider cannot describe degrades to an empty object', () => {
    // A foreign Standard Schema with no IR: the caller reports the rejection as drift, so the
    // one thing this must not do is throw and take the generated contract test with it.
    const foreign = {
      '~standard': { version: 1 as const, vendor: 'other', validate: () => ({ value: 1 }) },
    };
    expect(sampleInput(foreign)).toEqual({});
  });

  test("a pattern past the generator's subset yields a value the schema rejects, not a throw", () => {
    // The honest half of "best effort": a lookahead cannot be walked, so the sample fails its own
    // schema and contractTestsFor turns that into X_CONTRACT_DRIFT naming `input:`.
    const digits = t.string.pattern(/^(?=\d)\d+$/);
    expect(sampleInput(digits)).toBe('sample');
    expect(accepts(digits)).toBe(false);
  });

  // A real app's inputs, each of which drifted before the walker read its pattern: days, months,
  // 64/96-hex digests, digit-only tax ids, 43-char base64url tokens.
  test.each([
    ['day', /^\d{4}-\d{2}-\d{2}$/],
    ['month', /^\d{4}-(0[1-9]|1[0-2])$/],
    ['digest', /^[0-9a-f]{64}$/],
    ['long digest', /^[0-9a-f]{96}$/],
    ['tax id', /^\d{9}$/],
    ['token', /^[A-Za-z0-9_-]{43}$/],
    ['reference', /^ORD-\d{4}$/],
  ] as const)('a %s pattern is sampled from the pattern itself, and owes nothing', (_, pattern) => {
    const schema = t.object({ value: t.string.pattern(pattern) });
    expect(accepts(schema)).toBe(true);
    expect(sampleGaps(schema)).toEqual([]);
  });

  test('a pattern sample is the same on every call', () => {
    const digest = t.string.pattern(/^[0-9a-f]{64}$/);
    expect(sampleInput(digest)).toBe(sampleInput(digest) as string);
  });

  test('a pattern sample stays inside the length bounds declared beside it', () => {
    const bounded = t.string.min(5).max(6).pattern(/^\d+$/);
    expect(accepts(bounded)).toBe(true);
  });

  test('a pattern the default sample already meets keeps the default, byte for byte', () => {
    expect(sampleInput(t.string.pattern(/^[a-z]+$/))).toBe('sample');
  });
});

// `pattern` IS in the IR (`SchemaNode.pattern`), so "cannot be constructed" is knowable BEFORE the
// sample is handed to `invoke`. Without this the only report was `X_INPUT_INVALID` surfacing from
// the action's own parse, which reads as the action being wrong when the action is fine.
describe('sampleGaps', () => {
  test('names the dotted path of every field whose pattern no sample can satisfy', () => {
    const schema = t.object({
      orderRef: t.string.pattern(/^(?!ORD-0)ORD-\d{4}$/),
      note: t.string,
      nested: t.object({ code: t.string.pattern(/^\p{N}+$/u) }),
    });

    expect(sampleGaps(schema)).toEqual(['orderRef', 'nested.code']);
  });

  test('a pattern the default sample already satisfies is not a gap', () => {
    // `t.slug` and `t.cursor` carry patterns `'sample'` matches, so nothing is owed here.
    expect(sampleGaps(t.object({ handle: t.string.pattern(/^[a-z]+$/) }))).toEqual([]);
    expect(sampleGaps(t.object({ slug: t.slug, cursor: t.cursor }))).toEqual([]);
  });

  test('the root itself is nameable when the schema is a bare string', () => {
    expect(sampleGaps(t.string.pattern(/^\p{N}+$/u))).toEqual(['(the input)']);
  });

  test('an optional field is not sampled, so its pattern is not a gap', () => {
    const schema = t.object({ ref: t.string.pattern(/^ORD-\d{4}$/).optional() });
    expect(sampleGaps(schema)).toEqual([]);
  });

  test('an array whose minItems is past the sampling ceiling is a gap, never an allocation', () => {
    // 2 ** 32 is where `Array.from({ length })` throws a RangeError; anything near it allocates
    // that many samples first. Either way the generated test died instead of reporting.
    for (const min of [SAMPLE_ITEMS_MAX + 1, 2 ** 32]) {
      const schema = t.object({ ids: t.array(t.uuid, { min }) });
      expect(() => sampleInput(schema)).not.toThrow();
      expect(sampleGaps(schema)).toEqual(['ids']);
      expect(describeSampleGap(schema, 'ids')).toBe(`ids (needs at least ${min} items)`);
    }
  });

  test('an array at the ceiling is sampled whole, and owes nothing', () => {
    const schema = t.object({ ids: t.array(t.uuid, { min: SAMPLE_ITEMS_MAX }) });
    expect(sampleGaps(schema)).toEqual([]);
    expect(accepts(schema)).toBe(true);
  });

  test('a formatted string whose length bounds its fixed sample misses is a gap that names the bound', () => {
    // A format value is never padded or cut (that would break the format), so `t.email.min(30)`
    // sampled a 19-character address the schema refuses, and no gap said why.
    const schema = t.object({
      contact: t.email.min(30),
      site: t.url.max(10),
      id: t.uuid.min(36).max(36),
      plain: t.string.min(40),
    });
    expect(accepts(schema)).toBe(false);
    expect(sampleGaps(schema)).toEqual(['contact', 'site']);
    expect(describeSampleGap(schema, 'contact')).toBe('contact (needs at least 30 characters)');
    expect(describeSampleGap(schema, 'site')).toBe('site (needs at most 10 characters)');
    expect(describeSampleGap(schema, 'id')).toBe('id');
  });

  test('a slug or a cursor whose bounds or pattern the fixed sample misses is drawn from its pattern', () => {
    // Their pattern IS their validator, so unlike an email's a value walked from it is one.
    for (const schema of [
      t.slug.min(10),
      t.slug.max(3),
      t.slug.min(40).max(60),
      t.slug.pattern(/^[a-z]{12}$/),
      t.cursor.min(20),
      t.cursor.max(2),
      t.cursor.pattern(/^c_[0-9a-f]{16}$/),
    ]) {
      expect(accepts(schema)).toBe(true);
      expect(sampleGaps(schema)).toEqual([]);
      for (let seed = 0; seed < 25; seed += 1) {
        for (let run = 0; run < 16; run += 1) {
          const value = arbitrary(schema, { seed, run });
          expect([seed, run, value, schema.safeParse(value).issues]).toEqual([
            seed,
            run,
            value,
            undefined,
          ]);
        }
      }
    }
  });

  test('a node that says less than its parser is sampled from what it declares instead', () => {
    // An entity's `decimal()` column: a bare string on the wire, digits to its parser.
    const node: SchemaNode = { kind: 'string', sampledAs: { kind: 'enum', values: ['1.25'] } };
    const stating = (stated: SchemaNode): AnySchema => ({ ...t.string, node: stated });
    expect(sampleInput(stating(node))).toBe('1.25');
    expect(arbitrary(stating(node), { seed: 3, run: 9 })).toBe('1.25');
    expect(sampleInput(stating({ ...node, nullable: true }))).toBeNull();
    // Its gaps are the declared node's own, and nothing of it is published.
    const unmet = stating({ ...node, sampledAs: { kind: 'string', pattern: '^(?!a)b$' } });
    expect(sampleGaps(unmet)).toEqual(['(the input)']);
    expect(describeSampleGap(unmet, '(the input)')).toContain('must match');
    expect(nodeToJsonSchema(node)).toEqual({ type: 'string' });
  });

  test('a schema with no IR owes nothing — there is nothing to be missing', () => {
    const foreign = {
      '~standard': { version: 1 as const, vendor: 'other', validate: () => ({ value: 1 }) },
    };
    expect(sampleGaps(foreign)).toEqual([]);
  });
});

/**
 * The same prototype-chain read as `naming.ts`'s, one file over: `node.format` arrives from a
 * schema provider's IR, and `BY_FORMAT['constructor']` is the `Object` function rather than
 * `undefined`. It landed in the payload the policy contract test invokes with — a function where
 * the type says `string` — so the assertion that is meant to reach a policy failed the parse
 * instead.
 */
describe('a foreign format is looked up in the table, never on Object.prototype', () => {
  const foreignFormat = (format: string): AnySchema => {
    return {
      node: { kind: 'string', format },
      '~standard': { version: 1, vendor: 'other', validate: (value: unknown) => ({ value }) },
    } as unknown as AnySchema;
  };

  test('an unknown format samples the ordinary string, whatever the word is', () => {
    for (const format of ['constructor', 'valueOf', 'toString', 'invented-by-a-provider']) {
      expect(sampleInput(foreignFormat(format))).toBe('sample');
    }
  });

  test('a format this build does know still answers with its own shape', () => {
    expect(sampleInput(foreignFormat('email'))).toBe('sample@example.test');
  });
});

/**
 * The WRITE half of the same prototype hazard, and the one that loses data. `sample['__proto__']`
 * on a `{}` literal reaches `Object.prototype`'s SETTER: the required field never becomes an own
 * key and the sample's prototype is replaced by whatever the field sampled to. So the contract
 * test invokes with a payload its own schema rejects and reports the action as drifted — the
 * failure the sample exists to prevent. A field named `__proto__` reaches the IR through any
 * computed key (`t.object({ [name]: t.string })`) or a provider whose IR came from JSON.
 */
describe('a required field named after a prototype member becomes an own key', () => {
  const withField = (field: string): AnySchema => {
    return {
      node: {
        kind: 'object',
        properties: Object.fromEntries([
          ['keep', { kind: 'string' }],
          [field, { kind: 'string' }],
        ]),
      },
      '~standard': { version: 1, vendor: 'other', validate: (value: unknown) => ({ value }) },
    } as unknown as AnySchema;
  };

  // Held in a const, not written as a literal member access: `sample.__proto__` is the deprecated
  // ACCESSOR (biome's `noProto`), and the whole point is that this is an ordinary own key.
  const PROTO_KEY = '__proto__';

  test('__proto__ is set as a key, not applied as a prototype', () => {
    const sample = sampleInput(withField(PROTO_KEY)) as Record<string, unknown>;
    expect(Object.hasOwn(sample, PROTO_KEY)).toBe(true);
    expect(sample[PROTO_KEY]).toBe('sample');
    expect(Object.keys(sample).sort()).toEqual([PROTO_KEY, 'keep']);
  });

  test('the sample carries nothing off the prototype chain it was not given', () => {
    const sample = sampleInput(withField('keep2')) as Record<string, unknown>;
    expect(sample['constructor']).toBeUndefined();
    expect(sample['toString']).toBeUndefined();
  });
});

// `sampleInput` before the walker took a `Draw`, captured over the shared fixtures by running the
// pre-move `@ultimat3/action/src/sample-input.ts`. The minimal draw must answer it byte for byte:
// the policy assertion of every app's contract suite sends exactly these values.
const PRE_MOVE_SAMPLES =
  '{"string":"sample","number":0,"boolean":false,"uuid":"00000000-0000-4000-8000-000000000000","email":"sample@example.test","url":"https://example.test/sample","date":"2020-01-01T00:00:00.000Z","money":{"minor":0,"currency":"USD"},"timezone":"UTC","locale":"en","slug":"sample","cursor":"sample","string.min":"samplexxxxxxxxxxxxxx","string.max":"sam","string.between":"sampl","number.min":7,"number.max":-3,"int.min":1,"int.max":-4,"int.between":1,"enum":"draft","literal":7,"array":[],"array.bounded":["samp","samp"],"record":{},"union":"00000000-0000-4000-8000-000000000000","nullable":{"cover":null},"object":{"postId":"00000000-0000-4000-8000-000000000000","title":"sample","tags":[],"price":{"minor":0,"currency":"USD"},"author":{"id":"00000000-0000-4000-8000-000000000000","nickname":null}},"discriminated":{"kind":"a","size":1}}';

test('the minimal draw answers what sampleInput answered before the move, byte for byte', () => {
  const now = JSON.stringify(
    Object.fromEntries(SAMPLE_FIXTURES.map(([label, schema]) => [label, sampleInput(schema)])),
  );
  expect(now).toBe(PRE_MOVE_SAMPLES);
});
