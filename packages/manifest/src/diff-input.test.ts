import { describe, expect, test } from 'bun:test';
import { diffInput } from './diff-input';

const schema = (properties: Record<string, unknown>, required: string[], extra = {}) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
  ...extra,
});
const before = schema({ bank: { type: 'string' }, reference: { type: 'string' } }, ['bank']);
const kinds = (was: unknown, now: unknown) => diffInput('q', was, now).map((change) => change.kind);

describe('an input schema change', () => {
  test('a removed, retyped or newly required property is breaking, at its own path', () => {
    const cases: [unknown, string, string][] = [
      [schema({ bank: { type: 'string' } }, ['bank']), '.reference', 'member removed'],
      [
        schema({ bank: { type: 'number' }, reference: { type: 'string' } }, ['bank']),
        '.bank',
        'type string -> number',
      ],
      [
        schema({ bank: { type: 'string' }, reference: { type: 'string' } }, ['bank', 'reference']),
        '.reference',
        'member now required',
      ],
      [
        schema(
          { bank: { type: 'string' }, reference: { type: 'string' }, trigger: { type: 'string' } },
          ['bank', 'trigger'],
        ),
        '.trigger',
        'required member added',
      ],
      [{ type: 'array' }, '', 'type object -> array'],
    ];
    for (const [after, member, detail] of cases) {
      expect(diffInput('actions.a.input', before, after)).toEqual([
        { kind: 'breaking', path: `actions.a.input${member}`, detail },
      ]);
    }
  });

  test('a closed object opened to undeclared members refuses nothing it took', () => {
    const after = { ...before, additionalProperties: true };
    expect(kinds(before, after)).toEqual(['additive']);
    expect(kinds(after, before)).toEqual(['breaking']);
  });

  test('a new optional property is additive: every old payload still parses', () => {
    const after = schema(
      { bank: { type: 'string' }, reference: { type: 'string' }, trigger: { enum: ['user'] } },
      ['bank'],
    );
    expect(diffInput('actions.a.input', before, after)).toEqual([
      { kind: 'additive', path: 'actions.a.input.trigger', detail: 'member added' },
    ]);
  });

  test('an open schema (extra keys allowed) never reads additive: a new typed key can refuse old payloads', () => {
    const open = { ...before, additionalProperties: true };
    const openAfter = {
      ...open,
      properties: { ...open.properties, trigger: { type: 'string' } },
    };
    expect(kinds(open, openAfter)).toEqual(['breaking']);
    const { additionalProperties: _drop, ...omitted } = before;
    expect(
      kinds(omitted, {
        ...omitted,
        properties: { ...omitted.properties, trigger: { type: 'string' } },
      }),
    ).toEqual(['breaking']);
  });

  test('the same schema is no change; a new bound, or no schema at all, is never additive', () => {
    expect(diffInput('p', before, structuredClone(before))).toEqual([]);
    expect(kinds({ type: 'string' }, { type: 'string', minLength: 1 })).toEqual(['breaking']);
    expect(kinds(null, before)).toEqual(['breaking']);
    expect(kinds(before, undefined)).toEqual(['breaking']);
  });
});

describe('an input enum change', () => {
  const topics = (values: string[], extra = {}) =>
    schema({ topic: { enum: values } }, ['topic'], extra);

  test('a widened enum is additive: every old payload still parses', () => {
    expect(diffInput('actions.a.input', topics(['a', 'b']), topics(['a', 'b', 'c']))).toEqual([
      { kind: 'additive', path: 'actions.a.input.topic', detail: 'value added: "c"' },
    ]);
  });

  test('a removed enum value is breaking, and so is a widening beside a break', () => {
    const cases: [unknown, string, string][] = [
      [topics(['a']), '.topic', 'value removed: "b"'],
      [topics(['a', 'c']), '.topic', 'value removed: "b"'],
      [
        schema({ topic: { enum: ['a', 'b', 'c'] }, more: { type: 'string' } }, ['topic', 'more']),
        '.more',
        'required member added',
      ],
    ];
    for (const [after, member, detail] of cases) {
      const changes = diffInput('actions.a.input', topics(['a', 'b']), after);
      expect(changes.filter((change) => change.kind === 'breaking')).toEqual([
        { kind: 'breaking', path: `actions.a.input${member}`, detail },
      ]);
    }
  });

  test('a widened anyOf branch, the other untouched, is additive', () => {
    const union = (values: string[]) => ({ anyOf: [{ enum: values }, { type: 'number' }] });
    expect(diffInput('q', union(['a']), union(['a', 'b']))).toEqual([
      { kind: 'additive', path: 'q', detail: 'value added: "b"' },
    ]);
  });

  test('a reordered enum is no change', () => {
    expect(diffInput('q', topics(['a', 'b']), topics(['b', 'a']))).toEqual([]);
  });

  test('a widening where accepting more can refuse an old payload is breaking', () => {
    const notJudged = (keyword: string): string =>
      `\`${keyword}\` changed; not judged, so counted as breaking`;
    const cases: [unknown, unknown, string, string][] = [
      // oneOf: `b` now matches two branches, so it is refused.
      [
        { oneOf: [{ enum: ['a'] }, { type: 'string' }] },
        { oneOf: [{ enum: ['a', 'b'] }, { type: 'string' }] },
        'q',
        notJudged('oneOf'),
      ],
      // a literal is compared as a value, never as a schema.
      [
        { const: { enum: ['a'] } },
        { const: { enum: ['a', 'b'] } },
        'q',
        'value removed: {"enum":["a"]}',
      ],
      // a condition that matches more applies its `then` to more.
      // (parsed: a `then` key in a literal makes a thenable.)
      [
        JSON.parse('{"if":{"enum":["a"]},"then":{"const":"a"}}'),
        JSON.parse('{"if":{"enum":["a","b"]},"then":{"const":"a"}}'),
        'q',
        notJudged('if'),
      ],
      // a reference reaching the widened node from a `not`.
      [
        { anyOf: [{ enum: ['a'] }, { type: 'string' }], not: { $ref: '#/anyOf/0' } },
        { anyOf: [{ enum: ['a', 'b'] }, { type: 'string' }], not: { $ref: '#/anyOf/0' } },
        'q',
        notJudged('$ref'),
      ],
      // a widening beside a new constraint on the same node.
      [
        { enum: ['a'], type: 'string' },
        { enum: ['a', 'b'], type: 'string', minLength: 2 },
        'q',
        'minLength none -> 2',
      ],
      // a removed own `__proto__` property, at the top and nested: `in` would find the prototype.
      [
        JSON.parse('{"type":"object","properties":{"__proto__":{}},"additionalProperties":false}'),
        { type: 'object', properties: {}, additionalProperties: false },
        'q.__proto__',
        'member removed',
      ],
      [
        JSON.parse('{"items":{"properties":{"__proto__":{}},"additionalProperties":false}}'),
        { items: { properties: {}, additionalProperties: false } },
        'q[].__proto__',
        'member removed',
      ],
    ];
    for (const [was, now, path, detail] of cases) {
      const breaking = diffInput('q', was, now).filter((change) => change.kind === 'breaking');
      expect(breaking).toEqual([{ kind: 'breaking', path, detail }]);
    }
  });
});
