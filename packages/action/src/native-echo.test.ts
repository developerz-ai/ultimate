// `native.echo` over the real pipeline: a refused form gets back the text the person sent, whatever
// type the action's schema read it as. What may never come back is `native-answer.test.ts`'s too.

import { beforeEach, expect, test } from 'bun:test';
import { defineError } from '@ultimat3/core';
import { ACTION_ANSWER_PARAM } from '@ultimat3/core/page';
import { defineHttpConfig, httpServer, type Route } from '@ultimat3/http';
import { allow } from '@ultimat3/policy';
import { t } from '@ultimat3/schema';
import { action } from './action';
import { ACTION_ANSWER_COOKIE, parseActionAnswer } from './action-answer';
import { toPostBinding, toRoute } from './http';

const FullError = defineError({
  code: 'X_TEST_NATIVE_ECHO_FULL',
  status: 409,
  title: 'action native-echo fixture: no seat is left',
  cause: 'a fixture',
  fix: 'nothing: a fixture',
});

const seen: unknown[] = [];
beforeEach(() => {
  seen.length = 0;
});

const book = action({
  input: t.object({
    name: t.string.min(3),
    seats: t.number.int(),
    price: t.number.optional(),
    window: t.boolean.optional(),
    day: t.date.optional(),
    address: t.object({ floor: t.number.int(), password: t.string }).optional(),
  }),
  output: t.object({ id: t.string }),
  policy: allow(),
  native: {
    success: () => '/done',
    echo: ['name', 'seats', 'price', 'window', 'day', 'address.floor', 'address.password'],
  },
  handle: ({ input }) => {
    seen.push(input);
    throw new FullError();
  },
}).named('bookSeats');

/** The values a refused `body` gets back, read the way the next page reads them. */
async function echoed(route: Route, body: string, search = ''): Promise<unknown> {
  const response = await httpServer({
    routes: [route],
    config: defineHttpConfig({ rateLimit: { scope: 'process' } }),
  }).fetch(
    new Request(`http://dev.test${route.path}${search}`, {
      method: 'POST',
      headers: {
        accept: 'text/html',
        'content-type': 'application/x-www-form-urlencoded',
        origin: 'http://dev.test',
        referer: 'http://dev.test/seats',
      },
      body,
    }),
  );
  const to = new URL(response.headers.get('location') ?? '/', 'http://dev.test');
  const name = `${ACTION_ANSWER_COOKIE}_${to.searchParams.get(ACTION_ANSWER_PARAM)}=`;
  const line = response.headers.getSetCookie().find((cookie) => cookie.startsWith(name)) ?? '';
  const answer = parseActionAnswer(decodeURIComponent(line.slice(name.length).split(';')[0] ?? ''));
  return answer?.outcome === 'refusal' ? answer.values : expect.unreachable('it was not refused');
}

const FORM =
  'seats=03&price=1.50&window=true&day=2026-12-24&address.floor=2&address.password=hunter2';

test('a number, a boolean, a date and a nested field come back as the text that was sent', async () => {
  const typed = {
    seats: '03',
    price: '1.50',
    window: 'true',
    day: '2026-12-24',
    'address.floor': '2',
  };
  // Refused by the handler, then by the schema for another field: the typed ones were read by then.
  expect(await echoed(toRoute(book), `name=Ada&${FORM}`)).toEqual({ name: 'Ada', ...typed });
  expect(seen).toHaveLength(1);
  expect(seen[0]).toMatchObject({ seats: 3, price: 1.5, window: true, address: { floor: 2 } });
  expect(await echoed(toRoute(book), `name=x&${FORM}`)).toEqual({ name: 'x', ...typed });
  expect(seen).toHaveLength(1);
});

test('a page binding gives back the text the action read: its URL wins a name both carry', async () => {
  const route = toPostBinding(book, '/seats/book');
  expect(await echoed(route, 'name=Ada&seats=4', '?name=Grace')).toEqual({
    name: 'Grace',
    seats: '4',
  });
});
