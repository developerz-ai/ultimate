// `useFormKey` as a page's `load` meets it, and the field's way through a body: who gets a key, what
// it costs the page, and that no schema ever sees it.

import { describe, expect, test } from 'bun:test';
import { installLogSink, randomHex, userActor } from '@ultimat3/core';
import { FORM_KEY_FIELD } from '@ultimat3/core/page';
import type { RequestContext } from '@ultimat3/http';
import { defineHttpConfig, httpServer, withAnonymousRequest } from '@ultimat3/http';
import { allow } from '@ultimat3/policy';
import type { StandardSchemaV1 } from '@ultimat3/schema';
import { t } from '@ultimat3/schema';
import type { AnyAction } from './action';
import { action } from './action';
import { FORM_COOKIE, mintFormKey, useFormKey } from './form-key';
import { toRoute } from './http';

const KEY = /^[0-9a-f]{32}\.h1:[0-9a-f]{8}:[0-9a-f]{32}$/;
const BROWSER = /^[0-9a-f]{32}$/;
const config = defineHttpConfig({ rateLimit: { scope: 'process' } });

/** A public page a CDN may hold, whose render runs `load`. */
const page = (load: (ctx: RequestContext) => unknown, user?: string) =>
  httpServer({
    routes: [
      {
        method: 'GET',
        path: '/form',
        meta: { name: 'form', auth: 'public' },
        handler: (req) =>
          Response.json(load(req.ctx) ?? null, {
            headers: { 'cache-control': 'public, s-maxage=30' },
          }),
      },
    ],
    config,
    hooks: { authenticate: () => (user === undefined ? null : userActor({ id: user })) },
  });

const get = (cookie?: string): Request =>
  new Request('http://dev.test/form', { headers: cookie === undefined ? {} : { cookie } });

const browserCookie = (response: Response): string | undefined =>
  response.headers
    .getSetCookie()
    .find((line) => line.startsWith(`${FORM_COOKIE}=`))
    ?.split(';')[0]
    ?.slice(FORM_COOKIE.length + 1);

describe('useFormKey', () => {
  test('a member’s page gets a key of its own at every render, and no cookie', async () => {
    const server = page(useFormKey, 'u1');
    const [one, two] = [await server.fetch(get()), await server.fetch(get())];
    const keys = [await one.json(), await two.json()];
    expect(keys[0]).toMatch(KEY);
    expect(keys[1]).toMatch(KEY);
    expect(keys[0]).not.toBe(keys[1]);
    expect(browserCookie(one)).toBeUndefined();
  });

  test('an anonymous page gets a key and a browser cookie, and leaves every shared cache', async () => {
    const response = await page(useFormKey).fetch(get());
    expect(await response.json()).toMatch(KEY);
    expect(browserCookie(response)).toMatch(BROWSER);
    expect(response.headers.get('cache-control')).toContain('private');
    expect(response.headers.get('cache-control')).not.toContain('s-maxage');
  });

  test('a browser that holds a cookie keeps it, and its page is still its own', async () => {
    const held = randomHex(16);
    const response = await page(useFormKey).fetch(get(`${FORM_COOKIE}=${held}`));
    expect(browserCookie(response)).toBe(held);
    expect(response.headers.get('cache-control')).toContain('private');
  });

  test('a cookie of another shape is replaced: it could be anyone’s', async () => {
    const response = await page(useFormKey).fetch(get(`${FORM_COOKIE}=shared`));
    expect(browserCookie(response)).toMatch(BROWSER);
  });

  test('a shared document gets none, is warned, and stays cacheable', async () => {
    const lines: string[] = [];
    const uninstall = installLogSink((line) => {
      lines.push(line);
    });
    try {
      const server = page((ctx) => withAnonymousRequest(ctx, ctx.url, () => useFormKey()));
      const response = await server.fetch(get());
      expect(await response.json()).toBeNull();
      expect(response.headers.getSetCookie()).toEqual([]);
      expect(response.headers.get('cache-control')).toContain('s-maxage=30');
    } finally {
      uninstall();
    }
    expect(lines.filter((line) => line.includes('action.form-key.shared-document'))).toHaveLength(
      1,
    );
  });

  test('outside a request there is no visitor, so no key', () => {
    expect(useFormKey()).toBeNull();
  });
});

describe('the field on its way to the action', () => {
  const seen: unknown[] = [];
  // A schema of the app's own library, which takes the `File` a multipart field is.
  const withFile: StandardSchemaV1<unknown, unknown> = {
    '~standard': { version: 1, vendor: 'fixture', validate: (value) => ({ value }) },
  };
  const upload = action({
    input: withFile,
    output: t.object({ ok: t.boolean }),
    policy: allow(),
    native: { success: () => '/done' },
    handle: ({ input }) => {
      seen.push(input);
      return { ok: true };
    },
  }).named('uploadThing');
  const save = action({
    input: t.object({ title: t.string }),
    output: t.object({ ok: t.boolean }),
    policy: allow(),
    native: { success: () => '/done' },
    handle: ({ input }) => {
      seen.push(input);
      return { ok: true };
    },
  }).named('saveThing');
  const browser = randomHex(16);

  const send = (
    body: BodyInit,
    headers: Record<string, string> = {},
    target: AnyAction = save,
  ): Promise<Response> => {
    seen.length = 0;
    const route = toRoute(target);
    return httpServer({ routes: [route], config }).fetch(
      new Request(`http://dev.test${route.path}`, {
        method: 'POST',
        headers: { cookie: `${FORM_COOKIE}=${browser}`, origin: 'http://dev.test', ...headers },
        body,
      }),
    );
  };
  const page = { accept: 'text/html' };
  const form = (fields: Record<string, string | File>): FormData => {
    const data = new FormData();
    for (const [name, value] of Object.entries(fields)) data.append(name, value);
    return data;
  };

  test.each([
    [
      'a script posting the form as it is',
      () => form({ title: 'a', [FORM_KEY_FIELD]: mintFormKey() }),
    ],
    [
      'a page rendered before the signing secret rotated',
      () => form({ title: 'a', [FORM_KEY_FIELD]: `${randomHex(16)}.h1:00000000:${randomHex(16)}` }),
    ],
    ['a page that had no key to give', () => form({ title: 'a', [FORM_KEY_FIELD]: '' })],
  ])('%s: the schema never sees it', async (_name, body) => {
    const response = await send(body());
    expect(response.status).toBe(200);
    expect(seen).toEqual([{ title: 'a' }]);
  });

  test('a script posting it as JSON: the schema never sees it', async () => {
    const response = await send(JSON.stringify({ title: 'a', [FORM_KEY_FIELD]: mintFormKey() }), {
      'content-type': 'application/json',
    });
    expect(response.status).toBe(200);
    expect(seen).toEqual([{ title: 'a' }]);
  });

  test('a value no page was given is refused as any undeclared field is', async () => {
    const response = await send(form({ title: 'a', [FORM_KEY_FIELD]: 'my own' }));
    expect(response.status).toBe(400);
  });

  test('a file is compared by its bytes: the same one is a copy, another is not', async () => {
    const key = mintFormKey();
    const landing = async (content: string) => {
      const file = new File([content], 'a.txt', { type: 'text/plain' });
      const answer = await send(form({ title: 'a', file, [FORM_KEY_FIELD]: key }), page, upload);
      expect(answer.status).toBe(303);
      return answer.headers.get('location');
    };
    const first = await landing('one');
    expect(await landing('one')).toBe(first);
    expect(seen).toEqual([]);
    expect(await landing('two')).not.toBe(first);
    expect(seen).toHaveLength(1);
  });
});
