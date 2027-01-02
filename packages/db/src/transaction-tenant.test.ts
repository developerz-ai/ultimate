// A nested scope is a SAVEPOINT in the transaction the outermost BEGIN opened, and that BEGIN told
// row security whose rows it may touch. So a scope opened for another tenant inside it does not do
// what it says: that is an error in the log, by place, and a warning where row security is off. It
// runs as it always did; the next major refuses it with the code the line has.

import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { ctxOf, logger, runWithContext, serviceActor, userActor } from '@ultimat3/core';
import { recordingClient } from './fake';
import { withTransaction } from './transaction';
import { setTransactionSettings } from './transaction-settings';

const STAFF = userActor({ id: 'staff' });
const A = userActor({ id: 'ana', orgId: 'org-a' });
const B = userActor({ id: 'ben', orgId: 'org-b' });
const CROSS = serviceActor({ id: 'sweep' });

type Who = typeof A;

/** What row security tells each BEGIN, as `@ultimat3/entity`'s provider answers it. */
const armed = (): void =>
  setTransactionSettings(() => {
    const actor = asking;
    if (actor === CROSS) return { 'x.cross': 'on' };
    return actor.orgId === undefined || actor.orgId === null
      ? undefined
      : { 'x.tenant': String(actor.orgId) };
  });
let asking: Who = STAFF;

const as = <T>(actor: Who, run: () => Promise<T>): Promise<T> => {
  const before = asking;
  asking = actor;
  return runWithContext(ctxOf({ actor }), run).finally(() => {
    asking = before;
  });
};

afterEach(() => {
  setTransactionSettings(undefined);
});

interface Said {
  readonly level: 'warn' | 'error';
  readonly fields: Readonly<Record<string, unknown>>;
}

/** Every line about it that `work` wrote, whichever level. */
async function said(work: () => Promise<unknown>): Promise<readonly Said[]> {
  const spies = [spyOn(logger, 'warn'), spyOn(logger, 'error')] as const;
  try {
    await work();
    return spies.flatMap((spy, at) =>
      spy.mock.calls
        .filter(([message]) => message === 'db.transaction.tenant_changed')
        .map(
          ([, fields]) => ({ level: at === 0 ? 'warn' : 'error', fields: fields ?? {} }) as const,
        ),
    );
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

/** A scope for `inner` inside one for `outer`; what it answered, what was sent and what was said. */
async function nested(outer: Who, inner: Who) {
  const client = recordingClient();
  let answer: unknown;
  const lines = await said(async () => {
    answer = await as(outer, () =>
      withTransaction(() => as(inner, () => withTransaction(async () => 'ran')), { client }),
    );
  });
  return { answer, lines, savepoints: client.texts.filter((text) => text.includes('SAVEPOINT')) };
}

const CHANGES = [
  ['none, then a tenant', STAFF, A, 'no tenant', 'one tenant'],
  ['one tenant, then another', A, B, 'one tenant', 'another tenant'],
  ['a tenant, then every tenant', A, CROSS, 'one tenant', 'every tenant'],
  ['every tenant, then one', CROSS, B, 'every tenant', 'one tenant'],
] as const;

describe('with row security on', () => {
  beforeEach(armed);

  test.each(CHANGES)(
    '%s: it runs, and is an error in the log',
    async (_n, outer, inner, from, to) => {
      const { answer, lines, savepoints } = await nested(outer, inner);
      expect(answer).toBe('ran');
      expect(savepoints).toHaveLength(2);
      expect(lines).toMatchObject([
        {
          level: 'error',
          fields: { code: 'X_DB_TENANT_CHANGED', outer: from, inner: to },
        },
      ]);
    },
  );

  test('the line says where, what goes wrong and what to do, and names no tenant', async () => {
    const [line] = (await nested(A, B)).lines;
    expect(String(line?.fields['at'])).toMatch(
      /packages\/db\/src\/transaction-tenant\.test\.ts:\d+/,
    );
    expect(String(line?.fields['cause'])).toContain('34.0.0 refuses it');
    expect(String(line?.fields['fix'])).toContain('withTransaction');
    expect(JSON.stringify(line)).not.toContain('org-a');
    expect(JSON.stringify(line)).not.toContain('org-b');
  });

  test.each([
    ['the same tenant', A, A],
    ['none at all', STAFF, STAFF],
    // It asks for nobody's rows: what it may see is the scope's around it, as it always was.
    ['a scope that names no tenant, inside one that does', A, STAFF],
  ])('%s: a savepoint, and nothing to say', async (_name, outer, inner) => {
    const { answer, lines, savepoints } = await nested(outer, inner);
    expect(answer).toBe('ran');
    expect(savepoints).toHaveLength(2);
    expect(lines).toEqual([]);
  });

  test('the root is known by what its BEGIN sent, not by a second answer of the provider', async () => {
    const answers = [undefined, { 'x.tenant': 'org-a' }, { 'x.tenant': 'org-a' }];
    setTransactionSettings(() => answers.shift());
    const { lines } = await nested(STAFF, A);
    expect(lines).toMatchObject([{ fields: { outer: 'no tenant', inner: 'one tenant' } }]);
  });

  test('it says what goes wrong both ways: inside a narrower one, and inside a wider one', async () => {
    const [line] = (await nested(CROSS, B)).lines;
    expect(String(line?.fields['cause'])).toContain('does not find its rows');
    expect(String(line?.fields['cause'])).toContain('finds the rows of them all');
  });

  test('another setting of the app’s own provider is no tenant', async () => {
    setTransactionSettings(() => ({ 'app.user': asking.id, 'x.tenant': 'org-a' }));
    expect((await nested(A, B)).lines).toEqual([]);
  });

  test('a scope inside the nested one is judged against the root, which alone was told', async () => {
    const back = (): Promise<unknown> => as(A, () => withTransaction(async () => 'ran'));
    const lines = await said(() =>
      as(A, () =>
        withTransaction(() => as(STAFF, () => withTransaction(back)), {
          client: recordingClient(),
        }),
      ),
    );
    expect(lines).toEqual([]);
  });
});

describe('without row security', () => {
  test.each(CHANGES.filter(([, outer, inner]) => outer !== CROSS && inner !== CROSS))(
    '%s: it runs, and is a warning',
    async (_name, outer, inner, from, to) => {
      const { answer, lines } = await nested(outer, inner);
      expect(answer).toBe('ran');
      expect(lines).toMatchObject([
        { level: 'warn', fields: { code: 'X_DB_TENANT_CHANGED', outer: from, inner: to } },
      ]);
    },
  );

  test('nothing is said of the same tenant, of none, or of a scope outside any request', async () => {
    const lines = await said(async () => {
      await nested(A, A);
      await nested(STAFF, STAFF);
      await nested(A, STAFF);
      await withTransaction(() => withTransaction(async () => 'ran'), {
        client: recordingClient(),
      });
    });
    expect(lines).toEqual([]);
  });
});

test('it is said once for each place of a pool, two callers of one helper apart', async () => {
  const inTransaction = (): Promise<unknown> => withTransaction(async () => 'ran');
  const one = async (): Promise<unknown> => await inTransaction();
  const two = async (): Promise<unknown> => await inTransaction();
  const threeRounds = async () => {
    const client = recordingClient();
    const lines = await said(async () => {
      for (let round = 0; round < 3; round += 1) {
        await as(A, () =>
          withTransaction(() => as(B, async () => [await one(), await two()]), { client }),
        );
      }
    });
    return lines.map((line) => String(line.fields['at']));
  };
  const places = await threeRounds();
  expect(new Set(places).size).toBe(2);
  expect(places).toHaveLength(2);
  // A second database in the process has its own operator to tell, and a second run its own log.
  expect(await threeRounds()).toHaveLength(2);
});
