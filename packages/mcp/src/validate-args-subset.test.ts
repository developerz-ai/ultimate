// The wire subset's one rule, executable: `@ultimat3/schema`'s `toWireSchema` publishes ONLY
// keywords `validate-args.ts` enforces — the validator every hand-written tool is held to.
//
// "Handing an agent a keyword the server ignores is worse than omitting it — the agent obeys a
// rule nothing checks and gets a silent pass." `format` was published verbatim and checked
// nowhere: a tool declaring `t.uuid` told the agent `format: 'uuid'` and then accepted
// `"not-a-uuid"` with `ok: true`, while the action's own parse rejected it. Two contracts for one
// declaration, and the agent was judged against the one it never saw.

import { describe, expect, test } from 'bun:test';
import { t, toWireSchema } from '@ultimat3/schema';
import { validateArgs } from './validate-args';
import type { JsonSchema } from './wire';

/**
 * Every keyword the wire subset may carry: each one is either ENFORCED by `validate-args.ts` or is
 * pure annotation that claims nothing about a value. A keyword that is neither is a silent pass.
 *
 * `x-ultimate-unknown-keys` is ENFORCED, not annotation: it decides whether an undeclared key is
 * dropped, kept, or refused, so it claims something about the value the handler receives. Listing
 * it as annotation while `validate-args.ts` read only `additionalProperties` is how a projected
 * `t.object` came to promise `strip` and answer `unknown property`.
 */
const ENFORCED = new Set([
  'type',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'enum',
  'const',
  'default',
  'minimum',
  'maximum',
  'minLength',
  'maxLength',
  'minItems',
  'maxItems',
  'pattern',
  'anyOf',
  'x-ultimate-unknown-keys',
]);
const ANNOTATION = new Set(['title', 'description']);

/** Every key that appears anywhere in a projected schema, at any depth. */
function keysIn(schema: JsonSchema, out: Set<string> = new Set()): Set<string> {
  for (const [key, value] of Object.entries(schema)) {
    out.add(key);
    if (key === 'properties') {
      for (const child of Object.values(value as Record<string, JsonSchema>)) keysIn(child, out);
    }
    if (key === 'items') keysIn(value as JsonSchema, out);
    if (key === 'anyOf') for (const branch of value as JsonSchema[]) keysIn(branch, out);
  }
  return out;
}

/** Every semantic format the framework has, in one declaration — the widest projection there is. */
const Everything = t.object({
  postId: t.uuid,
  contact: t.email,
  homepage: t.url,
  when: t.date,
  zone: t.timezone,
  locale: t.locale,
  handle: t.slug,
  cursor: t.cursor,
  title: t.string.min(1).max(10),
  count: t.number.int().min(1).max(50),
  nested: t.object({ childId: t.uuid }),
  tags: t.array(t.email),
  picks: t.array(t.string, { min: 1, max: 3 }),
  choice: t.enum(['a', 'b']),
  maybe: t.optional(t.uuid),
});

describe('toWireSchema publishes only what this server enforces', () => {
  test('no keyword outside the subset reaches the wire, at any depth', () => {
    for (const key of keysIn(toWireSchema(Everything))) {
      expect(ENFORCED.has(key) || ANNOTATION.has(key)).toBe(true);
    }
  });

  test('format specifically is dropped — it named a rule nothing checked', () => {
    const wire = toWireSchema(t.object({ postId: t.uuid, contact: t.email }));
    const properties = wire.properties ?? {};
    expect(Object.hasOwn(properties['postId'] ?? {}, 'format')).toBe(false);
    expect(Object.hasOwn(properties['contact'] ?? {}, 'format')).toBe(false);
    expect(properties['postId']?.type).toBe('string');
  });

  test('a format that also carries a pattern keeps the pattern, which IS enforced', () => {
    const wire = toWireSchema(t.object({ handle: t.slug }));
    const pattern = wire.properties?.['handle']?.pattern;
    expect(typeof pattern).toBe('string');
    expect(validateArgs(wire, { handle: 'NOT A SLUG' }).ok).toBe(false);
    expect(validateArgs(wire, { handle: 'a-slug' }).ok).toBe(true);
  });

  test('every published constraint refuses at least one value', () => {
    const wire = toWireSchema(Everything);
    const properties = wire.properties ?? {};
    // Each property inside an object: `validateArgs` refuses any non-object ROOT, so a bare
    // property schema answers `false` for every value and the bound under test never runs. The
    // accepted value beside each refusal is what proves the refusal came from the bound.
    const one = (key: string, value: unknown): boolean =>
      validateArgs(
        { type: 'object', properties: { [key]: properties[key] ?? {} } },
        { [key]: value },
      ).ok;
    // minLength/maxLength, minimum/maximum, enum, type and required all still bite.
    expect([one('title', ''), one('title', 'x'.repeat(11)), one('title', 'ok')]).toEqual([
      false,
      false,
      true,
    ]);
    expect([one('count', 0), one('count', 51), one('count', 1.5), one('count', 50)]).toEqual([
      false,
      false,
      false,
      true,
    ]);
    expect([one('choice', 'c'), one('choice', 'a')]).toEqual([false, true]);
    expect(validateArgs(wire, {}).ok).toBe(false);
  });

  test('an array count bound on the wire is one this server refuses on, both sides', () => {
    // Through an object: `validateArgs` refuses any non-object ROOT, so a bare property schema
    // would answer `false` for every value and prove nothing about the bound.
    const wire = toWireSchema(t.object({ picks: t.array(t.string, { min: 1, max: 3 }) }));
    expect(wire.properties?.['picks']).toMatchObject({ minItems: 1, maxItems: 3 });
    expect(validateArgs(wire, { picks: [] }).ok).toBe(false);
    expect(validateArgs(wire, { picks: ['a', 'b', 'c', 'd'] }).ok).toBe(false);
    expect(validateArgs(wire, { picks: ['a', 'b', 'c'] }).ok).toBe(true);
  });

  test('the undeclared key is dropped, not refused: the annotation decides the call', () => {
    // The reported typo, end to end: a closed projected object carries `strip`, and the key the
    // caller invented is dropped rather than refused.
    const wire = toWireSchema(t.object({ orgId: t.string }));
    expect(wire['x-ultimate-unknown-keys']).toBe('strip');
    expect(validateArgs(wire, { orgId: 'a', limt: 5 })).toEqual({
      ok: true,
      value: { orgId: 'a' },
    });
  });

  test('the shape itself is unchanged: properties, required and nesting survive', () => {
    const wire = toWireSchema(t.object({ postId: t.uuid, nested: t.object({ n: t.number }) }));
    expect(wire.type).toBe('object');
    expect(wire.required).toContain('postId');
    expect(wire.properties?.['nested']?.properties?.['n']?.type).toBe('number');
  });
});

/**
 * The same rule one level down: publishing a keyword this server enforces is not enough if the two
 * enforcers count in different UNITS. `minLength`/`maxLength` are minted by `@ultimat3/schema`'s
 * `charCount` — code points, which is what JSON Schema defines them over and what the action's own
 * re-parse applies — and `validate-args.ts` read `input.length`, which is UTF-16 code units.
 *
 * Both directions were live, and the second is the worse one: it refuses a call the tool would have
 * served, quoting a bound the agent obeyed, with no re-parse behind it to disagree.
 */
describe('the published bound and the enforced bound count the same unit', () => {
  const verdictsAgree = (schema: ReturnType<typeof t.string.min>, value: string): void => {
    const wire = toWireSchema(t.object({ title: schema }));
    const mcp = validateArgs(wire, { title: value });
    const parsed = t.object({ title: schema })['~standard'].validate({ title: value });
    const schemaOk = !(parsed instanceof Promise) && parsed.issues === undefined;
    expect(mcp.ok).toBe(schemaOk);
  };

  test('an astral string at the exact bound is not a silent pass', () => {
    // '👍a' is 3 UTF-16 code units and 2 code points, so `.length` reads it as satisfying min(3)
    // while the action's re-parse answers X_INPUT_INVALID — the silent pass this file exists for.
    verdictsAgree(t.string.min(3).max(3), '👍a');
  });

  test('an astral string inside the bound is not refused on a bound the agent obeyed', () => {
    // '👍👍' is 4 code units and 2 code points: max(3) admits it and `.length` refused it, with
    // nothing downstream to correct the answer.
    verdictsAgree(t.string.min(1).max(3), '👍👍');
  });

  test('and an ASCII string still decides the same way it always did', () => {
    verdictsAgree(t.string.min(3).max(3), 'abc');
    verdictsAgree(t.string.min(3).max(3), 'ab');
    verdictsAgree(t.string.min(1).max(3), 'abcd');
  });
});

/**
 * The twin of `validate-args.ts`'s `put`, on the schema side. A property NAME is the tool
 * author's, and `out[key] = …` is not an assignment for exactly one of them:
 * `__proto__` runs `Object.prototype`'s setter, so the published `properties` object loses its
 * prototype instead of gaining a key — the declared field vanishes from `tools/list`, and
 * `validate-args.ts` then reads the tool as declaring one field fewer than it does.
 */
describe('a property named __proto__ is a key, never a prototype', () => {
  test('it is published as an own property and the record keeps its prototype', () => {
    // A computed key: `{ __proto__: x }` in a literal IS the prototype setter, in the test too.
    const wire = toWireSchema(t.object({ ['__proto__']: t.string, postId: t.uuid }));
    const properties = wire.properties ?? {};

    expect(Object.getPrototypeOf(properties)).toBe(Object.prototype);
    expect(Object.hasOwn(properties, '__proto__')).toBe(true);
    expect(Object.keys(properties).sort()).toEqual(['__proto__', 'postId']);
    // And it survives the serialisation `tools/list` performs on it.
    // `Object.hasOwn` and not an index read: reading `.__proto__` off the round-tripped object
    // would ask the accessor rather than the key, which is the very confusion under test.
    expect(Object.hasOwn(JSON.parse(JSON.stringify(properties)), '__proto__')).toBe(true);
  });
});

/**
 * Asked by one adopter on 2026-09-07: does a per-argument `.describe()` reach `tools/list`? It does
 * — `@ultimat3/schema`'s `convert` carries `node.description` and `toWireSchema` keeps
 * `description` — so a catalog whose arguments carry no descriptions is a catalog whose actions
 * never called `.describe()`. Pinned here so the answer stays measured rather than remembered.
 */
describe('descriptions travel', () => {
  test("a per-argument .describe() is that property's description on the wire", () => {
    const wire = toWireSchema(
      t
        .object({
          sessionId: t.string.describe('the session to prompt, from sessionList'),
          text: t.string.describe('the prompt; a leading slash names a command'),
          plain: t.string,
        })
        .describe('one prompt for one session'),
    );
    expect(wire.description).toBe(
      'one prompt for one session; undeclared keys are accepted and silently stripped, ' +
        'not preserved',
    );
    expect(wire.properties?.['sessionId']?.description).toBe(
      'the session to prompt, from sessionList',
    );
    expect(wire.properties?.['text']?.description).toBe(
      'the prompt; a leading slash names a command',
    );
    expect(wire.properties?.['plain']?.description).toBeUndefined();
  });
});
