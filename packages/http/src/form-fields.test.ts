// A form body's fields are text; `body(schema)` and `bodyCoerced(schema)` coerce them toward the
// schema as a query route coerces a query string, and leave a JSON body's types the caller's own.

import { describe, expect, test } from 'bun:test';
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
