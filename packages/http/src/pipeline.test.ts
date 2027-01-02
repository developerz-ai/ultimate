import { describe, expect, test } from 'bun:test';
import { defineHttpConfig } from './config';
import type { AuthzDecision } from './hooks';
import { httpPipeline, PIPELINE_STAGES } from './pipeline';
import { rateLimiter } from './rate-limit';
import { jsonResponse, textResponse } from './response';
import { httpRouter, type Route } from './router';
import type { Schema } from './validate';

const titleSchema: Schema<{ title: string }> = {
  '~standard': {
    version: 1,
    vendor: 'ultimate-test',
    validate: (value: unknown) => {
      const record = (typeof value === 'object' && value !== null ? value : {}) as {
        title?: unknown;
      };
      return typeof record.title === 'string'
        ? { value: { title: record.title } }
        : { issues: [{ message: 'must be a string', path: ['title'] }] };
    },
  },
};

const routes: readonly Route[] = [
  {
    method: 'GET',
    path: '/public',
    meta: { name: 'public', auth: 'public' },
    handler: () => textResponse('ok'),
  },
  {
    method: 'GET',
    path: '/private',
    meta: { name: 'private', auth: 'required' },
    handler: (_request, ctx) => jsonResponse({ locale: ctx.locale, tz: ctx.tz }),
  },
  {
    method: 'POST',
    path: '/posts',
    meta: { name: 'posts.create', auth: 'public', input: titleSchema },
    handler: (_request, ctx) => jsonResponse({ input: ctx.input }),
  },
  {
    method: 'GET',
    path: '/guarded',
    meta: { name: 'guarded', auth: 'public', policy: 'post:publish' },
    handler: () => textResponse('never reached'),
  },
  {
    method: 'GET',
    path: '/self-guarded',
    meta: { name: 'self-guarded', auth: 'public', policy: 'post:publish', enforcedBy: 'handler' },
    handler: () => textResponse('the handler decided'),
  },
  {
    method: 'GET',
    path: '/posts/:id',
    meta: { name: 'posts.show', auth: 'public' },
    handler: () => textResponse('one post'),
  },
  {
    method: 'GET',
    path: '/boom/:id',
    meta: { name: 'boom', auth: 'public' },
    handler: () => {
      throw new TypeError('undefined is not a function');
    },
  },
];

const config = defineHttpConfig({
  rateLimit: { scope: 'process' },
  dev: false,
  buildId: null,
  hostname: '127.0.0.1',
});

interface PipelineTestOptions {
  actorId?: string;
  decision?: AuthzDecision;
  buildId?: string | null;
  rateLimitCapacity?: number;
  /** Fires whenever the `authorize` hook is consulted, so "never asked" is assertable. */
  onAuthorize?: () => void;
}

const pipelineWith = (options: PipelineTestOptions) => {
  const active =
    options.buildId === undefined
      ? config
      : defineHttpConfig({ rateLimit: { scope: 'process' }, dev: false, buildId: options.buildId });
  const decision = options.decision;
  const actorId = options.actorId;
  const onAuthorize = options.onAuthorize;
  const authorize = (): AuthzDecision => {
    onAuthorize?.();
    return decision ?? { allowed: true };
  };
  return httpPipeline({
    table: httpRouter(routes),
    config: active,
    limiter: rateLimiter({
      config: {
        enabled: true,
        defaultBucket: 'default',
        tenantBucket: null,
        scope: 'process',
        buckets: {
          default: { capacity: options.rateLimitCapacity ?? 100, refillPerSecond: 0.001 },
        },
      },
    }),
    hooks: {
      authenticate: () => (actorId === undefined ? null : ({ id: actorId } as never)),
      ...(decision === undefined ? {} : { authorize }),
    },
  });
};

const get = (path: string, init?: RequestInit) => new Request(`http://localhost${path}`, init);

describe('stage order', () => {
  test('is the documented order, and this test is the guarantee', () => {
    expect(PIPELINE_STAGES.map((stage) => stage.name)).toEqual([
      'request-id',
      'admit',
      'trace',
      'context',
      'locale',
      'auth',
      'rate-limit',
      'csrf',
      'body',
      'authz',
      'handler',
      'cache-headers',
      'error-map',
      'response',
      'compress',
    ]);
  });

  test('every stage documents why it sits where it does', () => {
    for (const stage of PIPELINE_STAGES) {
      expect(stage.why.length, `${stage.name} has no reason`).toBeGreaterThan(20);
    }
  });

  test('the runnable stages match the documented list one to one', () => {
    const pipeline = pipelineWith({});
    expect(pipeline.stages.map((stage) => stage.name)).toEqual(
      PIPELINE_STAGES.map((stage) => stage.name),
    );
    expect(pipeline.stages.every((stage) => typeof stage.run === 'function')).toBe(true);
  });

  // Each earlier stage is pinned PRESENT before it is ordered: `indexOf` answers -1 for a stage
  // that is not in the list at all, and -1 is less than every real index — so without these four
  // lines the assertion that a policy always sees parsed input passed on a pipeline with no
  // `body` stage in it. The later operand needs no such line: a -1 on the right of a
  // `toBeLessThan` fails loudly.
  test('body validation runs before authz, so a policy always sees parsed input', () => {
    const names = PIPELINE_STAGES.map((stage) => stage.name);
    expect(names).toContain('body');
    expect(names.indexOf('body')).toBeLessThan(names.indexOf('authz'));
    expect(names).toContain('auth');
    expect(names.indexOf('auth')).toBeLessThan(names.indexOf('rate-limit'));
    expect(names).toContain('context');
    expect(names.indexOf('context')).toBeLessThan(names.indexOf('auth'));
    expect(names).toContain('handler');
    expect(names.indexOf('handler')).toBeLessThan(names.indexOf('response'));
  });
});

describe('lifecycle', () => {
  test('a successful request carries request id, locale and security headers', async () => {
    const pipeline = pipelineWith({ actorId: 'actor-1' });
    const response = await pipeline.handle(
      get('/private', { headers: { 'accept-language': 'de-CH,de;q=0.9' } }),
      { role: 'web' },
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('x-request-id')).toBeTruthy();
    expect(response.headers.get('content-security-policy')).toContain("default-src 'self'");
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('server-timing')).toContain('total;dur=');
  });

  // `meta.auth` is only 'public' | 'required', so the page that greets a signed-in visitor by name
  // is a 'public' route. Keying the default off the route alone put that visitor's personalised
  // HTML in a shared cache for 60 seconds, to be served to everyone who asked next.
  test('a public route answers a signed-in actor privately, never shared-cacheable', async () => {
    const anonymous = await pipelineWith({}).handle(get('/public'), { role: 'web' });
    expect(anonymous.headers.get('cache-control')).toBe(
      'public, max-age=0, s-maxage=60, stale-while-revalidate=600',
    );
    // …and even then the cookie is part of the cache key.
    expect(anonymous.headers.get('vary')?.split(', ')).toContain('cookie');

    const signedIn = await pipelineWith({ actorId: 'actor-1' }).handle(get('/public'), {
      role: 'web',
    });
    const cacheControl = signedIn.headers.get('cache-control') ?? '';
    expect(cacheControl).toContain('private');
    expect(cacheControl).not.toContain('s-maxage');
    expect(cacheControl).not.toContain('public');
  });

  test('an unmatched route is problem+json, not an HTML page', async () => {
    const response = await pipelineWith({}).handle(get('/nope'), { role: 'web' });
    expect(response.status).toBe(404);
    expect(response.headers.get('content-type')).toContain('application/problem+json');
    const body = (await response.json()) as Record<string, unknown>;
    expect(body['code']).toBe('X_ROUTE_NOT_FOUND');
    expect(body['fix']).toContain("against this API's documentation");
    expect(body['fix']).not.toContain('x routes');
  });

  test("auth: 'required' with no actor is 401 before the handler runs", async () => {
    const response = await pipelineWith({}).handle(get('/private'), { role: 'web' });
    expect(response.status).toBe(401);
    expect(((await response.json()) as Record<string, unknown>)['code']).toBe('X_UNAUTHENTICATED');
  });

  // What the deployed app did to a person clicking a link: rendered the problem document as raw
  // text in the viewport. The document is right for the agent that asked for JSON and wrong for
  // the browser that asked for HTML, and `signInPath` is what separates them.
  test('a browser hitting the same route is sent to the sign-in page', async () => {
    const signIn = httpPipeline({
      table: httpRouter(routes),
      config: defineHttpConfig({
        rateLimit: { scope: 'process' },
        dev: false,
        signInPath: '/signin',
      }),
      hooks: { authenticate: () => null },
    });
    const response = await signIn.handle(get('/private', { headers: { accept: 'text/html' } }), {
      role: 'web',
    });
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('/signin?next=%2Fprivate');
  });

  test('an invalid body is 422 with the failing path in the cause', async () => {
    const response = await pipelineWith({}).handle(
      get('/posts', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 7 }),
      }),
      { role: 'web' },
    );
    expect(response.status).toBe(422);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body['code']).toBe('X_BODY_INVALID');
    expect(String(body['cause'])).toContain('title: must be a string');
  });

  test('a valid body reaches the handler already parsed', async () => {
    const response = await pipelineWith({}).handle(
      get('/posts', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'hello' }),
      }),
      { role: 'web' },
    );
    expect(await response.json()).toEqual({ input: { title: 'hello' } });
  });

  test('a declared policy with no authorizer fails closed', async () => {
    const response = await pipelineWith({}).handle(get('/guarded'), { role: 'web' });
    expect(response.status).toBe(403);
    expect(String(((await response.json()) as Record<string, unknown>)['cause'])).toContain(
      'no authorizer wired',
    );
  });

  test('a route enforced by its handler needs no authorizer and gets no second opinion', async () => {
    let asked = 0;
    const pipeline = pipelineWith({
      // Allowed, so a denial cannot be what proves the point — only the count can.
      decision: { allowed: true },
      onAuthorize: () => {
        asked += 1;
      },
    });

    // Two runs, one with a hook wired and one without: the stage stands down either way,
    // because the handler is where this route's policy is evaluated.
    expect((await pipeline.handle(get('/self-guarded'), { role: 'web' })).status).toBe(200);
    expect(asked).toBe(0);
    expect((await pipelineWith({}).handle(get('/self-guarded'), { role: 'web' })).status).toBe(200);
  });

  test('a policy denial becomes 403 and keeps the reason', async () => {
    const pipeline = pipelineWith({
      decision: { allowed: false, reason: 'actor does not own post', code: 'X_FORBIDDEN' },
    });
    const response = await pipeline.handle(get('/guarded'), { role: 'web' });
    expect(response.status).toBe(403);
    expect(String(((await response.json()) as Record<string, unknown>)['cause'])).toContain(
      'actor does not own post',
    );
  });

  test('an exhausted bucket is 429 with Retry-After', async () => {
    const pipeline = pipelineWith({ rateLimitCapacity: 1 });
    expect((await pipeline.handle(get('/public'), { role: 'web' })).status).toBe(200);
    const limited = await pipeline.handle(get('/public'), { role: 'web' });
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBeTruthy();
  });

  test('a stale client build id is refused as skew instead of getting a 404', async () => {
    const pipeline = pipelineWith({ buildId: 'build-2' });
    const response = await pipeline.handle(
      get('/public', { headers: { 'x-ultimate-build': 'build-1' } }),
      { role: 'web' },
    );
    expect(response.status).toBe(409);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body['code']).toBe('X_BUILD_SKEW');
  });

  // The refusal is the only response a stale service worker gets, so it is the only place it can
  // learn what to become. Without this header the worker cannot tell this 409 from any other and
  // goes on stamping the id that earned it — measured as a navigation loop no reload escapes.
  test('the skew refusal names the build the server is actually running', async () => {
    const pipeline = pipelineWith({ buildId: 'build-2' });
    const response = await pipeline.handle(
      get('/public', { headers: { 'x-ultimate-build': 'build-1' } }),
      { role: 'web' },
    );
    expect(response.status).toBe(409);
    expect(response.headers.get('x-ultimate-build')).toBe('build-2');
  });
});

// The `auth` stage answers 401 before `rate-limit` runs, so a request that FAILS a required route
// was never metered: an unauthenticated caller could ask a credential store about tokens for as
// long as it liked. The failure path spends an allowance keyed on the address alone.
describe('a failed credential is metered by address', () => {
  let lookups = 0;
  const metered = (enabled = true) => {
    lookups = 0;
    return httpPipeline({
      table: httpRouter(routes),
      config: defineHttpConfig({
        dev: false,
        buildId: null,
        rateLimit: {
          enabled,
          scope: 'process',
          buckets: { default: { capacity: 3, refillPerSecond: 0.001 } },
        },
      }),
      hooks: {
        authenticate: (request) => {
          lookups += 1;
          return request.header('cookie') === 'session=ok' ? ({ id: 'u1' } as never) : null;
        },
      },
    });
  };
  const from = (ip: string, path = '/private', headers: Record<string, string> = {}) =>
    [
      get(path, { headers: { accept: 'application/json', ...headers } }),
      { role: 'web', ip },
    ] as const;

  test('twelve anonymous requests against a capacity-3 bucket: the fourth is 429', async () => {
    const pipeline = metered();
    const statuses: number[] = [];
    const codes: string[] = [];
    let retryAfter = 0;
    for (let index = 0; index < 12; index += 1) {
      const response = await pipeline.handle(...from('203.0.113.9'));
      statuses.push(response.status);
      codes.push(((await response.json()) as { code: string }).code);
      if (index === 3) retryAfter = Number(response.headers.get('retry-after'));
    }
    expect(statuses).toEqual([401, 401, 401, ...Array.from({ length: 9 }, () => 429)]);
    expect(codes[3]).toBe('X_RATE_LIMITED');
    expect(retryAfter).toBeGreaterThan(0);
  });

  test('the allowance is the address’s, across every required route — not one per route', async () => {
    const pipeline = metered();
    for (let index = 0; index < 3; index += 1) await pipeline.handle(...from('203.0.113.9'));
    const other = await pipeline.handle(...from('203.0.113.9', '/private?again=1'));
    expect(other.status).toBe(429);
  });

  test('it is keyed on the address only: another address is served, the spent one is not', async () => {
    const pipeline = metered();
    for (let index = 0; index < 5; index += 1) await pipeline.handle(...from('203.0.113.9'));
    expect((await pipeline.handle(...from('198.51.100.4'))).status).toBe(401);
    // Refused BEFORE authenticate(), a valid session included: a right guess from an address that
    // has spent its failures must not be told apart from a wrong one
    // (`pipeline-unauthenticated.test.ts`).
    const member = await pipeline.handle(
      ...from('203.0.113.9', '/private', { cookie: 'session=ok' }),
    );
    expect(member.status).toBe(429);
    // A public route never spent it either: its anonymous callers have their own per-route key.
    expect((await pipeline.handle(...from('203.0.113.9', '/public'))).status).toBe(200);
  });

  test('a success spends nothing from it', async () => {
    const pipeline = httpPipeline({
      table: httpRouter(routes),
      config: defineHttpConfig({
        dev: false,
        buildId: null,
        rateLimit: {
          scope: 'process',
          defaultBucket: 'failures',
          buckets: {
            default: { capacity: 100, refillPerSecond: 1 },
            failures: { capacity: 1, refillPerSecond: 0.001 },
          },
        },
      }),
      hooks: {
        authenticate: (request) =>
          request.header('cookie') === 'session=ok' ? ({ id: 'u1' } as never) : null,
      },
    });
    // `/private` names no bucket, so a member spends `failures` under its OWN key — once.
    const member = () =>
      pipeline.handle(...from('203.0.113.9', '/private', { cookie: 'session=ok' }));
    expect((await member()).status).toBe(200);
    // The address's failure allowance is still whole: the first failure is a 401, not a 429.
    expect((await pipeline.handle(...from('203.0.113.9'))).status).toBe(401);
    expect((await pipeline.handle(...from('203.0.113.9'))).status).toBe(429);
  });

  test('a limiter the app switched off meters nothing here either', async () => {
    const pipeline = metered(false);
    for (let index = 0; index < 6; index += 1) {
      expect((await pipeline.handle(...from('203.0.113.9'))).status).toBe(401);
    }
    expect(lookups).toBe(6);
  });
});
