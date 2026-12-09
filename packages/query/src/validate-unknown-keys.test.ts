// #1281, for a read: `?limt=1` is refused as `X_INPUT_INVALID`, the key addressed by its path and
// `limit` named in the issue and the fix line. The route's own members — the page controls
// `_first`/`_after` and a download's `_token` — come off before the parse, so they are never refused.

import { describe, expect, test } from 'bun:test';
import { ctxOf, userActor } from '@ultimat3/core';
import type { HttpConfig } from '@ultimat3/http';
import { defineHttpConfig, httpServer } from '@ultimat3/http';
import { allow } from '@ultimat3/policy';
import { MAX_ISSUES, t } from '@ultimat3/schema';
import { QueryInputInvalidError } from './errors';
import { toQueryRoute } from './http';
import { parsedQueryInput } from './parsed-input';
import { query } from './query';
import { from } from './source';
import { parseQueryInput } from './validate';
import { unknownKeyRefusal } from './validate-unknown-keys';

interface Ticket {
  readonly id: string;
  readonly rank: number;
}

const tickets: readonly Ticket[] = [
  { id: 'a', rank: 1 },
  { id: 'b', rank: 2 },
  { id: 'c', rank: 3 },
];

const ticketPage = query({
  input: t.object({ limit: t.number.optional() }),
  policy: allow(),
  sql: ({ limit }) =>
    from<Ticket>('tickets', tickets)
      .orderBy('rank')
      .limit(limit ?? 50),
}).named('ticketPage');

const oneProcess = (): HttpConfig => defineHttpConfig({ rateLimit: { scope: 'process' } });
const route = toQueryRoute(ticketPage);

const read = (search: string): Promise<Response> =>
  httpServer({
    routes: [route],
    config: oneProcess(),
    hooks: { authenticate: () => userActor({ id: 'u1' }) },
  }).fetch(new Request(`http://dev.test${route.path}${search}`));

const refusalOf = async (run: () => Promise<unknown>): Promise<QueryInputInvalidError> => {
  const failure = await run().catch((error: unknown) => error);
  if (!(failure instanceof QueryInputInvalidError)) {
    return expect.unreachable(`expected a QueryInputInvalidError, got ${String(failure)}`);
  }
  return failure;
};

describe('a query input carrying an undeclared key', () => {
  test('over HTTP: 400 X_INPUT_INVALID, each key by path, `limit` in the fix line', async () => {
    expect((await read('?limit=1')).status).toBe(200);
    const typo = await read('?limit=1&limt=1&offset=5');

    expect(typo.status).toBe(400);
    const problem = (await typo.json()) as {
      code: string;
      fix: string;
      issues: readonly { path: string; message: string }[];
    };
    expect(problem.code).toBe('X_INPUT_INVALID');
    expect(problem.issues.map((issue) => issue.path)).toEqual(['limt', 'offset']);
    expect(problem.issues[0]?.message).toContain('"limit"');
    expect(problem.fix).toContain('remove "limt" in the caller — "limit" is already sent');
  });

  test('the fix line names the rename and still prints the schema', async () => {
    const failure = await refusalOf(() =>
      parseQueryInput(ticketPage.input, { limt: 1 }, 'ticketPage'),
    );
    expect(failure.code).toBe('X_INPUT_INVALID');
    expect(failure.fix).toContain('x queries show ticketPage --json');
    expect(failure.fix).toContain('rename "limt" to "limit"');
  });

  test("the route's page controls are the route's, and never refused", async () => {
    const paged = await read('?_first=2');
    expect(paged.status).toBe(200);
    const body = (await paged.json()) as { nextCursor: string | null };
    expect(body.nextCursor).not.toBeNull();
    const next = await read(`?_first=2&_after=${encodeURIComponent(String(body.nextCursor))}`);
    expect(next.status).toBe(200);
  });

  test('a live window keying its input is refused the same way the read is', async () => {
    const failure = await refusalOf(() => parsedQueryInput(ticketPage, { limit: 1, limt: 1 }));
    expect(failure.issues?.map((issue) => issue.path)).toEqual(['limt']);
    expect(await parsedQueryInput(ticketPage, { limit: 1 })).toEqual({ limit: 1 });
  });

  test('a server call is refused by the same parse: no surface keeps the old silence', async () => {
    const ctx = ctxOf({ actor: userActor({ id: 'u1' }) });
    const failure = await refusalOf(() =>
      ticketPage({ limit: 1, limt: 1 } as { limit: number }, { ctx }),
    );
    expect(failure.issues?.map((issue) => issue.path)).toEqual(['limt']);
  });

  // A parse that already filled the list leaves no room for an unknown-key issue: walking for one
  // was work no answer could carry, and a rename for a key the list does not hold misdirects.
  test('a parse that fills the issue budget earns no unknown-key walk: capped, no rename', async () => {
    const shape = t.object({ limit: t.number.optional(), items: t.array(t.number) });
    const raw = { items: Array.from({ length: MAX_ISSUES + 400 }, () => 'x'), limt: 1 };
    const failure = await refusalOf(() => parseQueryInput(shape, raw, 'bulk'));
    expect(failure.issues).toHaveLength(MAX_ISSUES);
    expect(failure.issuesTruncated).toBe(true);
    expect(failure.fix).not.toContain('rename');
  });

  test('otherwise the walk gets only the remaining budget, and a rename only for a listed key', async () => {
    const shape = t.object({ limit: t.number.optional(), items: t.array(t.number) });
    const raw = { items: Array.from({ length: MAX_ISSUES - 1 }, () => 'x'), zzzzzz: 1, limt: 2 };
    const failure = await refusalOf(() => parseQueryInput(shape, raw, 'bulk'));
    expect(failure.issues).toHaveLength(MAX_ISSUES);
    expect(failure.issues?.at(-1)?.path).toBe('zzzzzz');
    expect(failure.issuesTruncated).toBe(true);
    expect(failure.fix).not.toContain('rename');
    const direct = unknownKeyRefusal(shape, raw, 1);
    expect(direct.issues.map((issue) => issue.path)).toEqual(['zzzzzz']);
    expect(direct.truncated).toBe(true);
    expect(direct.rename).toBeUndefined();
    expect(unknownKeyRefusal(shape, raw, 0)).toEqual({ issues: [], truncated: true });
  });

  test('a near name the same object already carries: remove the extra key, never rename', async () => {
    const failure = await refusalOf(() =>
      parseQueryInput(ticketPage.input, { limit: 1, limt: 1 }, 'ticketPage'),
    );
    expect(failure.fix).toContain('remove "limt" in the caller — "limit" is already sent');
    expect(failure.fix).not.toContain('rename');
    expect(failure.issues?.[0]?.message).not.toContain('did you mean');
  });

  test('a key with no near declared name is refused with no rename', async () => {
    const failure = await refusalOf(() =>
      parseQueryInput(ticketPage.input, { zzzzzz: 1 }, 'ticketPage'),
    );
    expect(failure.fix).not.toContain('rename');
    expect(failure.issues?.[0]?.message).not.toContain('did you mean');
  });
});

test('an exactly full issue list is complete', () => {
  const raw = Object.fromEntries(
    Array.from({ length: MAX_ISSUES }, (_, index) => [`k${index}`, 1]),
  );
  const refusal = unknownKeyRefusal(t.object({ limit: t.number.optional() }), raw);
  expect(refusal.issues).toHaveLength(MAX_ISSUES);
  expect(refusal.truncated).toBe(false);
});

test('a clipped object path cannot produce a rename target', () => {
  const parent = 'p'.repeat(128);
  const schema = t.object({ [parent]: t.object({ limit: t.number.optional() }) });
  const refusal = unknownKeyRefusal(schema, { [parent]: { limt: 1 } });
  expect(refusal.issues[0]?.path).toBe(`${parent}…`);
  expect(refusal.issues[0]?.message).not.toContain('did you mean');
  expect(refusal.rename).toBeUndefined();
});
