// `strict: true` on the Anthropic wire is a promise the server checks: a schema outside the
// documented subset, or a request past one of the three caps, is a 400. Each rule is one case.
import { describe, expect, test } from 'bun:test';
import { t, toWireSchema } from '@ultimat3/schema';
import {
  anthropicTools,
  MAX_STRICT_OPTIONAL,
  MAX_STRICT_TOOLS,
  MAX_STRICT_UNIONS,
  strictSubset,
} from './anthropic-strict';
import type { JsonSchema, LlmTool } from './tools';

const object = (
  properties: Record<string, JsonSchema>,
  required = Object.keys(properties),
): JsonSchema => ({ type: 'object', properties, required, additionalProperties: false });

const tool = (name: string, input_schema: JsonSchema, strict = true): LlmTool => ({
  name,
  description: name,
  input_schema,
  strict,
});

const claimed = (tools: readonly LlmTool[]): readonly boolean[] =>
  anthropicTools(tools).map((one) => one.strict === true);

describe('strictSubset()', () => {
  test('a closed object of plain types, enums, nullables and arrays is inside it', () => {
    const schema = object({
      title: { type: 'string' },
      kind: { type: 'string', enum: ['a', 'b'] },
      note: { anyOf: [{ type: 'string' }, { type: 'null' }] },
      tags: { type: 'array', items: { type: 'string' }, minItems: 1 },
      nested: object({ n: { type: 'integer' } }),
    });
    expect(strictSubset(schema)).toEqual({ optional: 0, unions: 1 });
  });

  test.each<[string, JsonSchema]>([
    ['minLength', { type: 'string', minLength: 1 }],
    ['maxLength', { type: 'string', maxLength: 80 }],
    ['minimum', { type: 'number', minimum: 0 }],
    ['maximum', { type: 'number', maximum: 1 }],
    ['minItems above 1', { type: 'array', items: { type: 'string' }, minItems: 2 }],
    ['maxItems', { type: 'array', items: { type: 'string' }, maxItems: 5 }],
    ['pattern', { type: 'string', pattern: '^a' }],
    ['an open object', { type: 'object', properties: {}, additionalProperties: true }],
    ['an object that does not say', { type: 'object', properties: {} }],
    ['anyOf beside type', { type: 'string', anyOf: [{ type: 'string' }] }],
  ])('%s is outside it', (_name, child) => {
    expect(strictSubset(object({ child }))).toBeUndefined();
    // Nested one level down, and inside a union: the server checks the whole document.
    expect(strictSubset(object({ wrap: { anyOf: [object({ child }), { type: 'null' }] } }))).toBe(
      undefined,
    );
    expect(strictSubset(object({ list: { type: 'array', items: child } }))).toBeUndefined();
  });

  test('a projected schema keeps its weight: the x- extension is not an unknown keyword', () => {
    // `toWireSchema` annotates every object with `x-ultimate-unknown-keys`. Reading that as a
    // keyword outside the allow-list returned `undefined` for EVERY real action, so `strict` was
    // dropped from every tool and no test noticed. Same document, with and without the annotation,
    // must weigh the same — and at every depth, `properties` included.
    const plain = object({
      orgId: { type: 'string' },
      nested: object({ seatId: { type: 'string' } }),
    });
    const annotated: JsonSchema = {
      ...plain,
      'x-ultimate-unknown-keys': 'strip',
      properties: {
        orgId: { type: 'string' },
        nested: { ...object({ seatId: { type: 'string' } }), 'x-ultimate-unknown-keys': 'strip' },
      },
    };
    expect(strictSubset(annotated)).toEqual(strictSubset(plain));
    expect(strictSubset(annotated)).toEqual({ optional: 0, unions: 0 });
    // Only the `x-` namespace is skipped: a real keyword the provider may not accept still
    // disqualifies the document, or the allow-list would have stopped being one.
    expect(strictSubset({ ...plain, minProperties: 1 })).toBeUndefined();
    // And the real projection publishes exactly that annotation (`t` imported for the shape it
    // must AGREE with, so the two cannot drift apart in silence).
    expect(toWireSchema(t.object({ orgId: t.string }))['x-ultimate-unknown-keys']).toBe('strip');
  });

  test('optional keys and unions are counted through the whole document', () => {
    const schema = object(
      {
        a: { type: 'string' },
        b: object({ c: { anyOf: [{ type: 'string' }, { type: 'null' }] } }, []),
      },
      ['b'],
    );
    expect(strictSubset(schema)).toEqual({ optional: 2, unions: 1 });
  });
});

describe('anthropicTools()', () => {
  test('a tool that never asked for strict is never given it', () => {
    expect(claimed([tool('loose', object({ a: { type: 'string' } }), false)])).toEqual([false]);
  });

  test('the tool itself is sent unchanged apart from the flag', () => {
    const bounded = tool('bounded', object({ a: { type: 'string', minLength: 1 } }));
    const [sent] = anthropicTools([bounded]);
    expect(sent).toEqual({
      name: 'bounded',
      description: 'bounded',
      input_schema: bounded.input_schema,
    });
  });

  test('a projected action keeps strict: true, and no x- keyword is sent to the provider', () => {
    // `t.uuid` and `t.boolean` project to plain types, so the only thing between this schema and
    // the strict subset is the annotation under test (`t.string`'s `minLength` is outside it by
    // design, per this file's own list).
    const projected = toWireSchema(
      t.object({ orgId: t.uuid, nested: t.object({ seatId: t.uuid }), live: t.boolean }),
    );
    const [sent] = anthropicTools([tool('seatReport', projected)]);

    expect(sent?.strict).toBe(true);
    // Nothing outside the provider's own vocabulary travels: a key it does not know is a 400.
    expect(JSON.stringify(sent?.input_schema)).not.toContain('x-');
    // The rest of the document is untouched — the flag is not bought by weakening the schema.
    expect(sent?.input_schema.properties?.['nested']?.properties?.['seatId']?.type).toBe('string');
    expect(sent?.input_schema.additionalProperties).toBe(false);
  });

  test(`at most ${MAX_STRICT_TOOLS} tools of one request are strict`, () => {
    const many = Array.from({ length: MAX_STRICT_TOOLS + 3 }, (_, n) =>
      tool(`t${n}`, object({ a: { type: 'string' } })),
    );
    expect(claimed(many).filter(Boolean).length).toBe(MAX_STRICT_TOOLS);
  });

  test(`optional parameters across strict tools stop at ${MAX_STRICT_OPTIONAL}`, () => {
    const six = (name: string) =>
      tool(
        name,
        object(
          Object.fromEntries(Array.from({ length: 6 }, (_, n) => [`p${n}`, { type: 'string' }])),
          [],
        ),
      );
    // Four tools of six optionals reach the cap exactly; the fifth is sent without the flag.
    expect(claimed(['a', 'b', 'c', 'd', 'e'].map(six))).toEqual([true, true, true, true, false]);
  });

  test(`union parameters across strict tools stop at ${MAX_STRICT_UNIONS}`, () => {
    const unions = (name: string, count: number) =>
      tool(
        name,
        object(
          Object.fromEntries(
            Array.from({ length: count }, (_, n) => [
              `p${n}`,
              { anyOf: [{ type: 'string' as const }, { type: 'null' as const }] },
            ]),
          ),
        ),
      );
    expect(claimed([unions('a', 10), unions('b', 10), unions('c', 6)])).toEqual([
      true,
      false,
      true,
    ]);
  });
});
