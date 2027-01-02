// What a BROWSER gets from a production process when a request fails, which was the problem
// document — rendered as raw JSON in the viewport, cause and fix included — on every deployed
// Ultimate app until 10.x. The overlay stays the dev answer; these pin which is which.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { userActor } from '@ultimat3/core';
import { currentLocale, defineCatalogs, resetCatalogs, resetLocaleConfig } from '@ultimat3/i18n';
import { defineHttpConfig } from './config';
import type { ServerHooks } from './hooks';
import { httpPipeline } from './pipeline';
import { textResponse } from './response';
import { httpRouter, type Route } from './router';

const SECRET = 'connect ECONNREFUSED 10.0.0.7:5432 as postgres/hunter2';

const routes: readonly Route[] = [
  {
    method: 'GET',
    path: '/ok',
    meta: { name: 'ok', auth: 'public' },
    handler: () => textResponse('ok'),
  },
  {
    method: 'GET',
    path: '/boom',
    meta: { name: 'boom', auth: 'public' },
    handler: () => {
      throw new TypeError(SECRET);
    },
  },
  {
    method: 'POST',
    path: '/boom',
    meta: { name: 'form.boom', auth: 'required' },
    handler: () => Promise.reject(new TypeError(SECRET)),
  },
  {
    method: 'POST',
    path: '/path-only',
    meta: { name: 'form.pathOnly', auth: 'public', localeSource: 'path' },
    handler: () => Promise.reject(new TypeError(SECRET)),
  },
];

const pipelineWith = (options: { dev?: boolean; errorPage?: ServerHooks['errorPage'] } = {}) =>
  httpPipeline({
    table: httpRouter(routes),
    config: defineHttpConfig({
      rateLimit: { scope: 'process' },
      dev: options.dev ?? false,
      buildId: null,
    }),
    hooks: {
      authenticate: () => userActor({ id: 'reader', locale: 'en' }),
      ...(options.errorPage === undefined ? {} : { errorPage: options.errorPage }),
    },
  });

const browser = (path: string) =>
  new Request(`http://localhost${path}`, {
    headers: { accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' },
  });
const agent = (path: string) =>
  new Request(`http://localhost${path}`, { headers: { accept: 'application/json' } });

const form = (path: string, overrides: Record<string, string> = {}, method = 'POST') => {
  const headers = new Headers({
    accept: 'text/html',
    'accept-language': 'en',
    'content-type': 'application/x-www-form-urlencoded',
    'sec-fetch-mode': 'navigate',
    'sec-fetch-site': 'same-origin',
    referer: 'http://localhost/es/form',
    cookie: 'x_locale=en',
    ...overrides,
  });
  if (headers.get('referer') === '') headers.delete('referer');
  const body = headers.get('content-type') === 'application/json' ? '{"plan":"pro"}' : 'plan=pro';
  return new Request(`http://localhost${path}`, {
    headers,
    method,
    ...(method === 'POST' ? { body } : {}),
  });
};

describe('a browser, in production', () => {
  test('gets a page for a 404 — with the backlinks, and no problem document', async () => {
    const response = await pipelineWith().handle(browser('/nope'), { role: 'web' });
    expect(response.status).toBe(404);
    expect(response.headers.get('content-type')).toContain('text/html');
    expect(response.headers.get('cache-control')).toBe('no-store');
    const body = await response.text();
    expect(body).toStartWith('<!doctype html>');
    expect(body).toContain('Page not found');
    expect(body).toContain('https://github.com/developerz-ai/ultimate');
    expect(body).not.toContain('https://www.developerz.ai');
    expect(body).toContain('X_ROUTE_NOT_FOUND');
    // The fix line is an instruction for the author, and it names the app's own route table.
    expect(body).not.toContain('x routes --json');
  });

  test('gets a page for a 500 that leaks nothing off the throwable', async () => {
    const response = await pipelineWith().handle(browser('/boom'), { role: 'web' });
    expect(response.status).toBe(500);
    const body = await response.text();
    expect(body).not.toContain(SECRET);
    expect(body).not.toContain('10.0.0.7');
    expect(body).not.toContain('x errors explain');
    expect(body).toContain('Something broke on our side');
    // The request id is on the page and on the header, so a visitor can quote one thing.
    const requestId = response.headers.get('x-request-id') ?? 'absent';
    expect(body).toContain(requestId);
  });

  test('still gets the overlay in dev — the cause, the fix and the stack', async () => {
    const response = await pipelineWith({ dev: true }).handle(browser('/boom'), { role: 'web' });
    const body = await response.text();
    expect(body).toContain(SECRET);
    expect(body).toContain('x errors explain');
    expect(body).not.toContain('Built with Ultimate');
  });

  test("an app's own file wins, verbatim", async () => {
    const own = '<!doctype html><title>ours</title>Gone fishing';
    const seen: number[] = [];
    const response = await pipelineWith({
      errorPage: (status) => {
        seen.push(status);
        return status === 404 ? own : undefined;
      },
    }).handle(browser('/nope'), { role: 'web' });
    expect(seen).toEqual([404]);
    expect(await response.text()).toBe(own);
    expect(response.status).toBe(404);
  });

  test('a hook that has no file for this status leaves the framework page', async () => {
    const response = await pipelineWith({ errorPage: () => undefined }).handle(browser('/nope'), {
      role: 'web',
    });
    expect(await response.text()).toContain('Page not found');
  });

  test('a hook that throws degrades to the problem document, never to no answer', async () => {
    const response = await pipelineWith({
      errorPage: () => {
        throw new TypeError('the disk went away');
      },
    }).handle(browser('/nope'), { role: 'web' });
    expect(response.headers.get('content-type')).toContain('application/problem+json');
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ code: 'X_ROUTE_NOT_FOUND' });
  });
});

describe('native form error pages', () => {
  beforeEach(() => {
    defineCatalogs({ default: 'en', locales: { en: {}, es: {}, ro: {} } });
  });
  afterEach(() => {
    resetCatalogs();
    resetLocaleConfig();
  });

  test.each([
    ['/boom', 500, 'Algo falló de nuestro lado'],
    ['/nope', 404, 'Página no encontrada'],
  ])('uses the form language for %s', async (path, status, title) => {
    const seen: string[] = [];
    const pipeline = pipelineWith({
      errorPage: (_status, ctx) => {
        seen.push(ctx.locale, currentLocale());
        return undefined;
      },
    });
    const response = await pipeline.handle(form(path), { role: 'web' });
    expect(response.status).toBe(status);
    expect(seen).toEqual(['es', 'es']);
    expect(response.headers.get('content-language')).toBe('es');
    const body = await response.text();
    expect(body).toContain('<html lang="es">');
    expect(body).toContain(title);
  });

  test.each([
    ['an explicit path before matching', '/ro/nope?locale=es', 404, 'ro'],
    ['an explicit query before matching', '/nope?locale=ro', 404, 'ro'],
    ['a path-only route', '/path-only?locale=ro', 500, 'en'],
  ])('honors %s', async (_label, path, status, locale) => {
    const response = await pipelineWith().handle(form(path), { role: 'web' });
    expect(response.status).toBe(status);
    expect(response.headers.get('content-language')).toBe(locale);
    expect(await response.text()).toContain(`<html lang="${locale}">`);
  });

  test.each([
    ['missing', ''],
    ['malformed', 'http://[invalid/es/form'],
    ['relative', '/es/form'],
    ['fragment', 'http://localhost/es/form#x'],
    ['userinfo', 'http://user@localhost/es/form'],
    ['wrong scheme', 'https://localhost/es/form'],
    ['non-HTTP scheme with a matching origin', 'blob:http://localhost/es/form'],
    ['wrong host', 'http://else.test/es/form'],
    ['wrong port', 'http://localhost:9000/es/form'],
    ['unsupported locale', 'http://localhost/fr/form'],
  ])('keeps the negotiated fallback when the Referer is %s', async (_label, referer) => {
    const response = await pipelineWith().handle(form('/boom', { referer }), { role: 'web' });
    expect(response.status).toBe(500);
    expect(response.headers.get('content-language')).toBe('en');
    expect(await response.text()).toContain('<html lang="en">');
  });

  test.each<[string, string, Record<string, string>]>([
    ['ordinary GET', 'GET', {}],
    ['scripted form fetch', 'POST', { 'sec-fetch-mode': 'cors' }],
    ['client router without Fetch Metadata', 'POST', { 'x-ultimate-navigation': 'soft' }],
    ['JSON body', 'POST', { 'content-type': 'application/json' }],
  ])('does not infer a page locale for %s', async (_label, method, headers) => {
    const response = await pipelineWith().handle(form('/boom', headers, method), { role: 'web' });
    expect(response.status).toBe(500);
    expect(response.headers.get('content-language')).toBe('en');
    expect(await response.text()).toContain('<html lang="en">');
  });

  test('a JSON POST still gets its problem document without consulting the page hook', async () => {
    let asked = 0;
    const response = await pipelineWith({
      errorPage: () => {
        asked += 1;
        return undefined;
      },
    }).handle(form('/boom', { accept: 'application/json', 'content-type': 'application/json' }), {
      role: 'web',
    });
    expect(asked).toBe(0);
    expect(response.status).toBe(500);
    expect(response.headers.get('content-language')).toBe('en');
    expect(response.headers.get('content-type')).toContain('application/problem+json');
    expect(await response.json()).toMatchObject({ code: 'X_INTERNAL' });
  });
});

describe('an agent, in production', () => {
  test('still gets problem+json, and the hook is never consulted', async () => {
    let asked = 0;
    const response = await pipelineWith({
      errorPage: () => {
        asked += 1;
        return '<!doctype html>never';
      },
    }).handle(agent('/nope'), { role: 'web' });
    expect(asked).toBe(0);
    expect(response.headers.get('content-type')).toContain('application/problem+json');
    expect(await response.json()).toMatchObject({
      code: 'X_ROUTE_NOT_FOUND',
      // The caller's: an agent in production holds no checkout to run `x routes` in.
      fix: expect.stringMatching(/^check the method and the path against this API's documentation/),
    });
  });
});
