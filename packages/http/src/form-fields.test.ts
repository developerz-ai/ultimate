// A form body's fields are text; `body(schema)` and `bodyCoerced(schema)` coerce them toward the
// schema as a query route coerces a query string, and leave a JSON body's types the caller's own.

import { describe, expect, test } from 'bun:test';
import type { Schema } from '@ultimat3/schema';
import { t } from '@ultimat3/schema';
import { defineHttpConfig } from './config';
import { requestContext } from './context';
import { HttpError } from './errors';
import { UltimateRequest } from './request';

const post = (body: BodyInit, headers: Record<string, string> = {}) => {
  const url = new URL('https://example.com/x');
  const config = defineHttpConfig({ rateLimit: { scope: 'process' } });
  const ctx = requestContext({ url, method: 'POST', role: 'web', config });
  return new UltimateRequest(new Request(url, { method: 'POST', headers, body }), ctx);
};

const URLENCODED = { 'content-type': 'application/x-www-form-urlencoded' };
const schema = t.object({ ok: t.boolean, count: t.number.int(), tags: t.array(t.string) });

describe('a form body is coerced toward the schema', () => {
  test('body(schema): urlencoded text becomes the declared types', async () => {
    const req = post('ok=on&count=7&tags=a', URLENCODED);
    expect(await req.body(schema)).toEqual({ ok: true, count: 7, tags: ['a'] });
  });

  test('body(schema): multipart text, and a file passes through as sent', async () => {
    const form = new FormData();
    form.set('ok', 'false');
    form.set('count', '2');
    form.set('tags', 'a');
    form.set('file', new File(['the bytes'], 'notes.txt', { type: 'text/plain' }));
    const coerced = (await post(form).bodyCoerced(schema)) as Record<string, unknown>;
    expect([coerced['ok'], coerced['count'], coerced['tags']]).toEqual([false, 2, ['a']]);
    const file = coerced['file'];
    if (!(file instanceof File)) return expect.unreachable('the file field is a File');
    expect([file.name, await file.text()]).toEqual(['notes.txt', 'the bytes']);
  });

  test('a JSON body is never coerced', async () => {
    const req = post(JSON.stringify({ ok: 'true', count: '7', tags: [] }), {
      'content-type': 'application/json',
    });
    expect(await req.bodyCoerced(schema)).toEqual({ ok: 'true', count: '7', tags: [] });
    const error = await req.body(schema).then(
      () => undefined,
      (refused: unknown) => refused,
    );
    expect(error instanceof HttpError ? error.code : error).toBe('X_BODY_INVALID');
  });

  test('a field named __proto__ stays an own key, never the prototype', async () => {
    const coerced = (await post('__proto__=x&ok=on', URLENCODED).bodyCoerced(schema)) as object;
    expect(Object.getPrototypeOf(coerced)).toBeNull();
    expect(Object.getOwnPropertyDescriptor(coerced, '__proto__')?.value).toBe('x');
    expect(Object.getOwnPropertyDescriptor(coerced, 'ok')?.value).toBe(true);
  });
});

// #1630: a native form posts flat names; `route.mode` is the nested input's field.
describe('a field-path name fills a nested object input', () => {
  const nested = t.object({
    connector: t.string,
    route: t.object({
      mode: t.enum(['cloud', 'proxy']),
      proxy: t.object({ port: t.number.int(), tls: t.boolean }).optional(),
    }),
  });

  test('urlencoded `a.b` and `a.b.c` become the declared objects, coerced at every depth', async () => {
    const req = post(
      'connector=c1&route.mode=proxy&route.proxy.port=8080&route.proxy.tls=on',
      URLENCODED,
    );
    expect(await req.body(nested)).toEqual({
      connector: 'c1',
      route: { mode: 'proxy', proxy: { port: 8080, tls: true } },
    });
  });

  test('multipart takes the same names, and the flat name is gone from the input', async () => {
    const form = new FormData();
    form.set('connector', 'c1');
    form.set('route.mode', 'cloud');
    const coerced = (await post(form).bodyCoerced(nested)) as Record<string, unknown>;
    expect(coerced['route']).toEqual({ mode: 'cloud' });
    expect(Object.hasOwn(coerced, 'route.mode')).toBe(false);
  });

  test('a dotted name the schema declares no object for is left as sent', async () => {
    const coerced = (await post('connector=c1&other.x=1', URLENCODED).bodyCoerced(
      nested,
    )) as Record<string, unknown>;
    expect(coerced['other.x']).toBe('1');
    expect(Object.hasOwn(coerced, 'route')).toBe(false);
  });

  test('a nested __proto__ stays an own key, never the prototype', async () => {
    const coerced = (await post('route.__proto__=x&route.mode=cloud', URLENCODED).bodyCoerced(
      nested,
    )) as Record<string, Record<string, unknown>>;
    const route = coerced['route'] ?? {};
    expect(Object.getOwnPropertyDescriptor(route, '__proto__')?.value).toBe('x');
    expect(route['mode']).toBe('cloud');
    expect(({} as Record<string, unknown>)['x']).toBeUndefined();
  });
});

// A browser posts every empty control as `name=`: to an OPTIONAL member that is the box left
// blank, and as `''` it was refused by every schema but `t.string.min(0)`.
describe('an empty box is no value', () => {
  const read = async (shape: Schema<unknown>, body: string) =>
    ((await post(body, URLENCODED).body(t.object({ a: shape, z: t.string }))) as { a?: unknown }).a;
  const sent = async (shape: Schema<unknown>, body: string) => {
    const fields = (await post(body, URLENCODED).bodyCoerced(
      t.object({ a: shape, z: t.string }),
    )) as object;
    return Object.hasOwn(fields, 'a') ? (fields as { a: unknown }).a : 'absent';
  };

  test.each([
    ['text', t.string.optional()],
    ['a number', t.number.int().optional()],
    ['a date', t.date.optional()],
    ['a select', t.enum(['x', 'y']).optional()],
    ['an email', t.email.optional()],
    [
      'a pattern',
      t.string
        .min(0)
        .pattern(/^[a-z]{2}$/)
        .optional(),
    ],
    ['a list', t.array(t.string).optional()],
    ['a union', t.union(t.uuid, t.number).optional()],
  ])('%s left blank is absent', async (_name, shape) => {
    expect(await sent(shape, 'a=&z=1')).toBe('absent');
    expect(await read(shape, 'a=&z=1')).toBeUndefined();
  });

  test('a list of blank boxes is absent, one with an answer keeps every box', async () => {
    const list = t.array(t.string).optional();
    expect(await sent(list, 'a=&a=&z=1')).toBe('absent');
    expect(await sent(list, 'a=&a=x&z=1')).toEqual(['', 'x']);
  });

  test('a default stands in for the blank', async () => {
    expect(await read(t.number.int().default(7), 'a=&z=1')).toBe(7);
  });

  test('a member that takes null is null: clearing the box clears the value', async () => {
    expect(await read(t.string.nullable(), 'a=&z=1')).toBeNull();
    expect(await read(t.string.nullable().optional(), 'a=&z=1')).toBeNull();
    expect(await read(t.date.nullable().default(null), 'a=&z=1')).toBeNull();
    // Not sent at all is still absent: the form drew no such box.
    expect(await sent(t.string.nullable().optional(), 'z=1')).toBe('absent');
  });

  test('a member an empty text answers keeps its answer', async () => {
    expect(await sent(t.string.min(0).optional(), 'a=&z=1')).toBe('');
    expect(await sent(t.string.min(0).nullable(), 'a=&z=1')).toBe('');
    expect(await sent(t.string.min(0).pattern(/^\d*$/).optional(), 'a=&z=1')).toBe('');
    expect(await sent(t.union(t.number, t.string.min(0)).optional(), 'a=&z=1')).toBe('');
    expect(await sent(t.array(t.string.min(0)).optional(), 'a=&z=1')).toEqual(['']);
    // `''` spells `false`, as in a query string.
    expect(await sent(t.boolean.optional(), 'a=&z=1')).toBe(false);
    expect(await sent(t.boolean.default(true), 'a=&z=1')).toBe(false);
  });

  test('a REQUIRED member left blank is still refused, against its own name', async () => {
    for (const shape of [t.string, t.number.int(), t.date, t.enum(['x'])]) {
      const refused = await read(shape, 'a=&z=1').catch((error: unknown) => error);
      if (!(refused instanceof HttpError)) return expect.unreachable('a blank required member');
      expect(refused.code).toBe('X_BODY_INVALID');
    }
  });

  test('an optional group left blank is absent; one with any answer is judged whole', async () => {
    const group = t
      .object({ street: t.string, unit: t.string.optional(), geo: t.object({ lat: t.number }) })
      .optional();
    expect(await sent(group, 'a.street=&a.unit=&a.geo.lat=&z=1')).toBe('absent');
    expect(await sent(group, 'a.street=Elm&a.unit=&a.geo.lat=1&z=1')).toEqual({
      street: 'Elm',
      geo: { lat: 1 },
    });
    expect(await sent(group, 'a.street=&a.unit=3&a.geo.lat=&z=1')).toEqual({
      street: '',
      unit: '3',
      geo: { lat: '' },
    });
    // A name the group never declared is validation's to refuse, blank or not.
    expect(await sent(group, 'a.ghost=&z=1')).toEqual({ ghost: '' });
  });

  test('multipart takes the same rule, and a JSON blank stays the caller’s own', async () => {
    const form = new FormData();
    form.set('a', '');
    form.set('z', '1');
    const shape = t.object({ a: t.string.optional(), z: t.string });
    expect(await post(form).body(shape)).toEqual({ z: '1' });
    const json = post(JSON.stringify({ a: '', z: '1' }), { 'content-type': 'application/json' });
    expect(await json.bodyCoerced(shape)).toEqual({ a: '', z: '1' });
  });
});
