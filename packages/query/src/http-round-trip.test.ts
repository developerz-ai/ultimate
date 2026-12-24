// The typed read client against the route it derives, for the values a search string cannot spell on
// its own: a `Date`, an EMPTY array and a `null`. Each is something the client's types accept, so
// each has to arrive as the value the caller wrote.

import { describe, expect, test } from 'bun:test';
import { userActor } from '@ultimat3/core';
import { defineHttpConfig, httpServer } from '@ultimat3/http';
import type { Actor } from '@ultimat3/policy';
import { can } from '@ultimat3/policy';
import type { InferInput } from '@ultimat3/schema';
import { coerceQuery, t } from '@ultimat3/schema';
import type { FetchLike } from './client';
import { toQueryRoute } from './http';
import type { AnyQuery } from './query';
import { query } from './query';
import { from } from './source';

interface Seen {
  readonly id: string;
  readonly since: string;
  readonly tags: readonly string[];
  readonly labels: readonly string[] | null;
  readonly kinds: readonly string[];
}

const reader: Actor = { ...userActor({ id: 'u1' }), permissions: ['feed:read'] };

const Input = t.object({
  since: t.date,
  tags: t.array(t.string),
  labels: t.array(t.string).optional(),
  kinds: t.array(t.string).default(['post']),
});

/** Answers the PARSED input back as its one row, so the test reads what the handler was handed. */
const echo = query({
  input: Input,
  policy: can('feed:read'),
  sql: ({ since, tags, labels, kinds }) =>
    from<Seen>('echo', [
      { id: 'a', since: since.toISOString(), tags, labels: labels ?? null, kinds },
    ]),
}).named('echo');

function clientFor(target: AnyQuery): FetchLike {
  const server = httpServer({
    routes: [toQueryRoute(target)],
    config: defineHttpConfig({ rateLimit: { scope: 'process' } }),
    hooks: { authenticate: () => reader },
  });
  return (input, init) => server.fetch(new Request(input, init));
}

const SINCE = new Date('2026-03-04T05:06:07.089Z');

describe('the typed client and the route agree on what a value is', () => {
  test('a Date arrives as the instant the caller passed', async () => {
    const call = echo.client({ baseUrl: 'http://dev.test', fetch: clientFor(echo) });
    const [row] = await call({ since: SINCE, tags: ['x'] });
    expect(row?.since).toBe('2026-03-04T05:06:07.089Z');
  });

  test('an empty REQUIRED array arrives as an empty array', async () => {
    const call = echo.client({ baseUrl: 'http://dev.test', fetch: clientFor(echo) });
    const [row] = await call({ since: SINCE, tags: [] });
    expect(row?.tags).toEqual([]);
  });

  test('a REQUIRED array a client from before `_empty` left out is still the empty one', async () => {
    const at = `http://dev.test/_x/query/echo?since=${SINCE.toISOString()}`;
    const response = await clientFor(echo)(at, {});
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject([{ tags: [], kinds: ['post'] }]);
  });

  test('a one-item and a many-item array arrive as written', async () => {
    const call = echo.client({ baseUrl: 'http://dev.test', fetch: clientFor(echo) });
    expect((await call({ since: SINCE, tags: ['x'] }))[0]?.tags).toEqual(['x']);
    expect((await call({ since: SINCE, tags: ['x', 'y'] }))[0]?.tags).toEqual(['x', 'y']);
  });

  test('an absent OPTIONAL array stays absent, and an absent DEFAULTED one takes its default', async () => {
    // Absence already has a meaning for these two, and it is the schema's: reading `[]` here
    // would overwrite a declared default with a value nobody sent.
    const call = echo.client({ baseUrl: 'http://dev.test', fetch: clientFor(echo) });
    const [row] = await call({ since: SINCE, tags: [] });
    expect(row?.labels).toBeNull();
    expect(row?.kinds).toEqual(['post']);
  });
});

interface Dated {
  readonly id: string;
  readonly at: Date;
  readonly note: string;
  readonly replies: readonly { readonly at: Date | null }[];
}

/** A read whose rows carry instants — at the top, inside a nested list, and beside plain text. */
const dated = query({
  input: t.object({}),
  policy: can('feed:read'),
  sql: () =>
    from<Dated>('dated', [
      { id: 'a', at: SINCE, note: SINCE.toISOString(), replies: [{ at: SINCE }, { at: null }] },
    ]),
}).named('dated');

const single = query({
  input: t.object({}),
  policy: can('feed:read'),
  single: true,
  sql: () => from<Dated>('dated', [{ id: 'a', at: SINCE, note: 'n', replies: [] }]),
}).named('datedOne');

describe('a read that answers instants', () => {
  test('a Date in a row reaches the typed client as a Date, and text stays text', async () => {
    const call = dated.client({ baseUrl: 'http://dev.test', fetch: clientFor(dated) });
    const [row] = await call({});
    expect(row?.at).toEqual(SINCE);
    expect(row?.replies.map((reply) => reply.at)).toEqual([SINCE, null]);
    expect(row?.note).toBe('2026-03-04T05:06:07.089Z');
  });

  test('a page and a single read revive the same way', async () => {
    const call = dated.client({ baseUrl: 'http://dev.test', fetch: clientFor(dated) });
    const page = await call.page({}, { first: 5 });
    expect(page.rows[0]?.at).toEqual(SINCE);
    const response = await clientFor(single)('http://dev.test/_x/query/dated-one', {});
    expect(response.headers.get('x-ultimate-dates')).not.toBeNull();
    expect(((await response.json()) as { at: unknown }).at).toBe(SINCE.toISOString());
  });
});

interface Ticket {
  readonly id: string;
  readonly assignee: string | null;
  readonly team: string;
  readonly state: string | null;
}

const TICKETS: readonly Ticket[] = [
  { id: 'free', assignee: null, team: 'x', state: null },
  { id: 'taken', assignee: 'ann', team: 'y', state: 'open' },
];

const Filter = t.object({
  assignee: t.string.nullable().optional(),
  teams: t.array(t.string).optional(),
  state: t.string.nullable().default('open'),
});

/** Every row its filters let through: a member the handler never sees filters nothing out. */
const tickets = query({
  input: Filter,
  policy: can('feed:read'),
  sql: ({ assignee, teams, state }) =>
    from<Ticket>(
      'tickets',
      TICKETS.filter(
        (row) =>
          (assignee === undefined || row.assignee === assignee) &&
          (teams === undefined || teams.includes(row.team)) &&
          row.state === state,
      ),
    ),
}).named('tickets');

/** The search string the typed client writes for `input`, and the rows the route answers it. */
async function overHttp(input: InferInput<typeof Filter>) {
  const serve = clientFor(tickets);
  let url = '';
  const call = tickets.client({
    baseUrl: 'http://dev.test',
    fetch: (at, init) => {
      url = at;
      return serve(at, init);
    },
  });
  const rows = await call(input);
  return { ids: rows.map((row) => row.id), search: new URL(url).search };
}

const answer = async (search: string) => {
  const response = await clientFor(tickets)(`http://dev.test/_x/query/tickets${search}`, {});
  return { status: response.status, body: (await response.json()) as unknown };
};

describe('an empty filter never widens a read', () => {
  const ctx = { actor: reader };

  for (const input of [
    { assignee: null, state: null },
    { teams: [], state: null },
    { state: null },
    { assignee: null, teams: ['x'], state: null },
    {},
  ] satisfies InferInput<typeof Filter>[]) {
    test(`${JSON.stringify(input)} answers over HTTP what it answers in process`, async () => {
      const inProcess = (await tickets(input, ctx)).map((row) => row.id);
      expect((await overHttp(input)).ids).toEqual(inProcess);
    });
  }

  test('the wire form: one `_empty` / `_null` entry per member, in the sorted place', async () => {
    const { search } = await overHttp({ state: 'open', assignee: null, teams: [] });
    expect(search).toBe('?_null=assignee&state=open&_empty=teams');
  });

  test('a page keeps them, with its own controls last', async () => {
    const serve = clientFor(tickets);
    const seen: string[] = [];
    const page = await tickets
      .client({
        baseUrl: 'http://dev.test',
        fetch: (at, init) => {
          seen.push(new URL(at).search);
          return serve(at, init);
        },
      })
      .page({ assignee: null, state: null }, { first: 5 });
    expect(page.rows.map((row) => row.id)).toEqual(['free']);
    expect(seen).toEqual(['?_null=assignee&_null=state&_first=5']);
  });

  test('a client from before these controls is answered as it always was', async () => {
    expect((await answer('')).body).toMatchObject([{ id: 'taken' }]);
    expect((await answer('?teams=y')).body).toMatchObject([{ id: 'taken' }]);
  });

  test('a server from before them refuses the call: it never answers the wider read', async () => {
    // What that server did with the string: coerce it, no control read off it, then `runQuery`.
    const old = coerceQuery(Filter, { _null: 'assignee' });
    await expect(tickets(old as never, ctx)).rejects.toBeUltimateError('X_INPUT_INVALID');
  });

  test('a member sent both as a value and as empty is refused, never resolved', async () => {
    for (const search of [
      '?assignee=ann&_null=assignee',
      '?teams=x&_empty=teams',
      '?_empty=teams&_null=teams',
    ]) {
      expect(await answer(search)).toMatchObject({
        status: 400,
        body: { code: 'X_INPUT_INVALID' },
      });
    }
  });

  test('a control naming no such member, or the wrong kind of one, is refused by the schema', async () => {
    for (const search of ['?_null=ghost', '?_null=teams', '?_empty=assignee', '?_null=__proto__']) {
      expect(await answer(search)).toMatchObject({
        status: 400,
        body: { code: 'X_INPUT_INVALID' },
      });
    }
  });
});
