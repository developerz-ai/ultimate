// A read is projected to `GET /_x/query/<kebab>`, so its input has to survive a query STRING —
// characters, no nesting. `client.ts` encoded a nested object as `JSON.stringify(item)`
// and skipped a `null`, while `coerceQuery` has no inverse for either, so the typed client
// type-checked calls the server's own route then rejected. The declaration is where that stops.

import { describe, expect, test } from 'bun:test';
import { ctxOf, isUltimateError, type UltimateError } from '@ultimat3/core';
import { allow, can } from '@ultimat3/policy';
import { coerceQuery, t } from '@ultimat3/schema';
import { queryClientMethodFor } from './client';
import { query } from './query';
import { searchOf } from './search-string';
import { from } from './source';

interface Row {
  readonly id: string;
}

/** Named for the primitive, never `declare`: `declare(x);` at statement position is parsed as
 * an ambient TypeScript declaration and ELIDED, so the call this file exists to make never ran. */
const declareQuery = (input: Parameters<typeof query>[0]['input']) =>
  query({
    input,
    policy: can('feed:read'),
    sql: () => from<Row>('rows', []),
  });

const refusal = (input: Parameters<typeof query>[0]['input']): { code: string; cause: string } => {
  try {
    declareQuery(input);
    return { code: 'resolved', cause: '' };
  } catch (error) {
    return isUltimateError(error)
      ? { code: error.code, cause: error.cause }
      : { code: String(error), cause: '' };
  }
};

describe('an input a query string cannot carry is refused where it is declared', () => {
  test('a nested object names the offending key', () => {
    const denied = refusal(
      t.object({ orgId: t.uuid, filter: t.object({ status: t.string, limit: t.number }) }),
    );
    expect(denied.code).toBe('X_QUERY_INPUT_UNENCODABLE');
    expect(denied.cause).toContain('filter');
  });

  test('a record, a money value and an array of objects are the same refusal', () => {
    for (const input of [
      t.object({ tags: t.record(t.string) }),
      t.object({ price: t.money }),
      t.object({ rows: t.array(t.object({ a: t.string })) }),
      // Any JSON value may be an object, which a search string cannot carry.
      t.object({ payload: t.json() }),
    ]) {
      expect(refusal(input).code).toBe('X_QUERY_INPUT_UNENCODABLE');
    }
  });

  test('a REQUIRED nullable key is refused — a client older than `_null` sends nothing for it', () => {
    expect(refusal(t.object({ since: t.nullable(t.date) })).code).toBe('X_QUERY_INPUT_UNENCODABLE');
  });

  test('optional or defaulted, a nullable key is fine', () => {
    expect(refusal(t.object({ since: t.nullable(t.date).optional() })).code).toBe('resolved');
    expect(refusal(t.object({ since: t.nullable(t.date).default(null) })).code).toBe('resolved');
  });

  test('an input that is not an object at all carries nothing — searchOf answers ""', () => {
    expect(refusal(t.string).code).toBe('X_QUERY_INPUT_UNENCODABLE');
  });

  test('a schema this package cannot introspect is left alone, never guessed at', () => {
    const foreign = {
      '~standard': {
        version: 1 as const,
        vendor: 'other',
        validate: (value: unknown) => ({ value }),
      },
    };
    expect(refusal(foreign).code).toBe('resolved');
  });
});

/** The URL the typed client actually builds, so the encoder under test is the shipped one. */
const wireFor = async (called: unknown): Promise<URLSearchParams> => {
  let url = '';
  const method = queryClientMethodFor('feed', {
    baseUrl: 'http://x',
    fetch: async (input) => {
      url = input;
      return new Response('[]', { headers: { 'content-type': 'application/json' } });
    },
  });
  await method(called as never);
  return new URL(url).searchParams;
};

describe('every input the declaration allows round-trips through the wire', () => {
  const input = t.object({
    orgId: t.uuid,
    title: t.string,
    limit: t.number.int(),
    live: t.boolean,
    since: t.date,
    status: t.enum(['draft', 'published']),
    tags: t.array(t.string),
    cursor: t.string.optional(),
    page: t.number.default(1),
  });

  test('the client URL -> coerceQuery -> parse gives back what the caller passed', async () => {
    const called = {
      orgId: '00000000-0000-4000-8000-000000000001',
      title: 'hello world',
      limit: 25,
      live: true,
      since: '2026-02-01T00:00:00.000Z',
      status: 'draft' as const,
      tags: ['a', 'b'],
    };
    const parsed = input.parse(coerceQuery(input, await wireFor(called)));

    expect(parsed.orgId).toBe(called.orgId);
    expect(parsed.title).toBe(called.title);
    expect(parsed.limit).toBe(25);
    expect(parsed.live).toBe(true);
    expect(parsed.since.toISOString()).toBe(called.since);
    expect(parsed.status).toBe('draft');
    expect(parsed.tags).toEqual(['a', 'b']);
    // Omitted on the wire, so the schema's own answers stand — never `undefined` for a default.
    expect(parsed.cursor).toBeUndefined();
    expect(parsed.page).toBe(1);
  });

  test('a one-element array is still an array on the far side', async () => {
    // `URLSearchParams` cannot tell one repeat from a scalar; `coerceQuery` reads the node.
    expect(coerceQuery(input, await wireFor({ tags: ['only'] }))['tags']).toEqual(['only']);
  });
});

describe('a null inside a list is refused when it is sent, never when it is declared', () => {
  const input = t.object({ owners: t.array(t.nullable(t.string)) });

  test('the declaration is accepted, and a list without one crosses', async () => {
    expect(refusal(input).code).toBe('resolved');
    expect(
      input.parse(coerceQuery(input, await wireFor({ owners: ['ana', 'null'] }))).owners,
    ).toEqual(['ana', 'null']);
  });

  test('sent, it is a rejection whose fix is the call that leaves the null out', async () => {
    // It arrived as the text "null": other rows than the same call in process, and no error.
    const sent = wireFor({ owners: [null, 'ana'] });
    const refused = await sent.then(
      () => undefined,
      (error: unknown) => error,
    );
    if (!isUltimateError(refused)) return expect.unreachable(`sent, got ${String(refused)}`);
    expect(refused.code).toBe('X_QUERY_INPUT_UNENCODABLE');
    expect(refused.cause).toContain('owners');
    // The printed edit, run as it stands on the input that was refused.
    const repair = (error: UltimateError, sentInput: object): unknown =>
      new Function('input', `return ${error.fix}`)(sentInput);
    expect(repair(refused, { owners: [null, 'ana'], page: 2 })).toEqual({
      owners: ['ana'],
      page: 2,
    });
    // A member no identifier spells, too.
    const odd = { 'owner-ids': [null, 'ana'] };
    try {
      searchOf(odd);
      expect.unreachable('a null inside a list was sent');
    } catch (error) {
      if (!isUltimateError(error)) throw error;
      expect(repair(error, odd)).toEqual({ 'owner-ids': ['ana'] });
    }
  });

  test('an undefined item is refused as a null is, and either way the call answers a promise', async () => {
    const send = queryClientMethodFor('feed', {
      baseUrl: 'http://x',
      fetch: () => expect.unreachable('no request exists for an input the URL cannot carry'),
    });
    for (const item of [null, undefined]) {
      // Called outside the assertion: a refusal thrown here would miss a caller's `.catch()`.
      const answer = send({ owners: ['ana', item] } as never);
      await expect(answer).rejects.toBeUltimateError('X_QUERY_INPUT_UNENCODABLE');
    }
  });

  test('a call that never crosses HTTP reads the null as it is', async () => {
    let seen: unknown;
    const owned = query({
      input,
      policy: allow('public'),
      sql: ({ owners }) => {
        seen = owners;
        return from<Row>('rows', []);
      },
    }).named('ownedBy');
    await owned({ owners: [null, 'ana'] }, { ctx: ctxOf({}) });
    expect(seen).toEqual([null, 'ana']);
  });
});

describe('the names `searchOf` lists empty and null members under cannot be declared as input', () => {
  test('`_empty` and `_null` are refused at query(), naming what the route reads them as', () => {
    for (const [key, sent] of [
      ['_empty', '[]'],
      ['_null', 'null'],
    ] as const) {
      const denied = refusal(t.object({ orgId: t.uuid, [key]: t.string.optional() }));
      expect(denied.code).toBe('X_QUERY_INPUT_UNENCODABLE');
      expect(denied.cause).toContain(`${key} is reserved`);
      expect(denied.cause).toContain(`sent as ${sent}`);
    }
  });
});

describe('the route’s page controls cannot be declared as input', () => {
  test('`_first` and `_after` are refused at query(), naming the control', () => {
    for (const key of ['_first', '_after']) {
      const denied = refusal(t.object({ orgId: t.uuid, [key]: t.string.optional() }));
      expect(denied.code).toBe('X_QUERY_INPUT_UNENCODABLE');
      expect(denied.cause).toContain(`${key} is reserved`);
    }
  });

  test('the bare names are still ordinary input — reserving them would break a declared limit', () => {
    expect(refusal(t.object({ first: t.number.optional(), after: t.string.optional() })).code).toBe(
      'resolved',
    );
  });
});
