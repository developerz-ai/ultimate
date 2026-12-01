// #1281: the published input contract states how undeclared keys are handled, without changing
// parsing or `additionalProperties`.

import { describe, expect, test } from 'bun:test';
import { toJsonSchema } from './json-schema';
import { t } from './t';

describe('the unknown-input-key contract (#1281)', () => {
  test('an object says undeclared keys are stripped, without changing additionalProperties', () => {
    const schema = toJsonSchema(t.object({ id: t.uuid }), { includeDialect: false });
    expect(schema['x-ultimate-unknown-keys']).toBe('strip');
    // The flip is forbidden: `false` stays, and MCP's validateArgs keeps rejecting on it.
    expect(schema.additionalProperties).toBe(false);
  });

  test('prose states acceptance only when a description already rides on the object', () => {
    const described = toJsonSchema(t.object({ id: t.uuid }).describe('an input'), {
      includeDialect: false,
    });
    expect(described.description).toBe(
      'an input; undeclared keys are accepted and silently stripped, not preserved',
    );
    // A schema with no description publishes none, so exact-shape consumers are unaffected.
    expect(toJsonSchema(t.object({ id: t.uuid }), { includeDialect: false }).description).toBe(
      undefined,
    );
  });

  test('a record says undeclared keys are preserved, keeping its value schema', () => {
    const record = toJsonSchema(t.record(t.number), { includeDialect: false });
    // A key the caller chose IS a declared key on a record: `t.record(t.number).safeParse({ a: 1,
    // b: 2 })` returns both, so publishing `strip` described a contract the parser disproves.
    expect(record['x-ultimate-unknown-keys']).toBe('preserve');
    expect(record.additionalProperties).toEqual({ type: 'number' });
  });

  test('a money strips: its parser rebuilds the value from minor, currency and scale', () => {
    // `t.money.safeParse({ minor: 1, currency: 'USD', x: 2 })` answers `{ minor, currency }`, so
    // money publishes the strip half even though its `additionalProperties` is `false` too.
    const money = toJsonSchema(t.money, { includeDialect: false });
    expect(money['x-ultimate-unknown-keys']).toBe('strip');
    // The annotation is a claim about parsing only: `additionalProperties` is untouched.
    expect(money.additionalProperties).toBe(false);
  });

  test('declared-key validation is unchanged: an invalid value still fails', () => {
    const schema = t.object({ id: t.uuid });
    expect(
      schema
        .safeParse({ id: 'not-a-uuid', extra: 1 })
        .issues?.some((issue) => issue.path?.[0] === 'id'),
    ).toBe(true);
    expect(
      schema.safeParse({ id: '2f8a3e9c-1b2d-4f60-8f7e-9a0b1c2d3e4f', extra: 1 }).issues,
    ).toBeUndefined();
  });

  test('an unrefined object gains only the annotation and no other new keys', () => {
    const schema = toJsonSchema(t.object({ id: t.uuid }), { includeDialect: false });
    expect(Object.keys(schema).sort()).toEqual([
      'additionalProperties',
      'properties',
      'required',
      'type',
      'x-ultimate-unknown-keys',
    ]);
  });

  test('the annotation reaches nested objects at every depth', () => {
    const schema = toJsonSchema(t.object({ nested: t.object({ id: t.uuid }) }), {
      includeDialect: false,
    });
    expect(schema['x-ultimate-unknown-keys']).toBe('strip');
    expect(schema.properties?.['nested']?.['x-ultimate-unknown-keys']).toBe('strip');
  });
});
