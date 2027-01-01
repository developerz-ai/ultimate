// A nested scope is a SAVEPOINT in the transaction the outermost BEGIN opened, and that BEGIN told
// row security whose rows it may touch. So a scope opened for another tenant inside it is refused,
// by name: its inserts were refused by the server and its updates matched no row, silently. Without
// row security the same code works today, so there it is said once and refused by the next major.

import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { ctxOf, logger, runWithContext, serviceActor, userActor } from '@ultimat3/core';
import { recordingClient } from './fake';
import { withTransaction } from './transaction';
import { resetTenantNotices, setTransactionSettings } from './transaction-settings';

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

beforeEach(resetTenantNotices);
afterEach(() => {
  setTransactionSettings(undefined);
});

/** A scope for `inner` inside one for `outer`; what it answered, and what was sent. */
async function nested(outer: Who, inner: Who) {
  const client = recordingClient();
  const answer = await as(outer, () =>
    withTransaction(
      () => as(inner, () => withTransaction(async () => 'ran')).catch((error: unknown) => error),
      { client },
    ),
  );
  return { answer, sent: client.texts };
}

describe('with row security on', () => {
  beforeEach(armed);

  test.each([
    ['none, then a tenant', STAFF, A],
    ['one tenant, then another', A, B],
    ['a tenant, then every tenant', A, CROSS],
    ['every tenant, then one', CROSS, B],
  ])('%s: the nested scope is refused before its SAVEPOINT', async (_name, outer, inner) => {
    const { answer, sent } = await nested(outer, inner);
    expect(answer).toBeUltimateError('X_DB_TENANT_CHANGED');
    expect(sent.join('\n')).not.toContain('SAVEPOINT');
    // The outer scope is untouched: its caller may go on, and commit.
    expect(sent.at(-1)).toBe('COMMIT');
  });

  test('the refusal says what to do and names no tenant', async () => {
    const { answer } = await nested(A, B);
    const text = JSON.stringify({
      cause: (answer as { cause: string }).cause,
      fix: (answer as { fix: string }).fix,
    });
    expect(text).toContain('withTransaction');
    expect(text).not.toContain('org-a');
    expect(text).not.toContain('org-b');
  });

  test.each([
    ['the same tenant', A, A],
    ['none at all', STAFF, STAFF],
    // It asks for nobody's rows: what it may see is the scope's around it, as it always was.
    ['a scope that names no tenant, inside one that does', A, STAFF],
  ])('%s: it is a savepoint, as before', async (_name, outer, inner) => {
    const { answer, sent } = await nested(outer, inner);
    expect(answer).toBe('ran');
    expect(sent.filter((text) => text.includes('SAVEPOINT'))).toHaveLength(2);
  });

  test('another setting of the app’s own provider is no tenant', async () => {
    setTransactionSettings(() => ({ 'app.user': asking.id, 'x.tenant': 'org-a' }));
    expect((await nested(A, B)).answer).toBe('ran');
  });

  test('a scope inside the nested one is judged against the root, which alone was told', async () => {
    const client = recordingClient();
    const answer = await as(A, () =>
      withTransaction(
        () =>
          as(STAFF, () =>
            withTransaction(() =>
              as(A, () => withTransaction(async () => 'ran')).catch((error: unknown) => error),
            ),
          ),
        { client },
      ),
    );
    expect(answer).toBe('ran');
  });
});

describe('without row security', () => {
  const said = async (work: () => Promise<unknown>) => {
    const warn = spyOn(logger, 'warn');
    try {
      await work();
      return warn.mock.calls.filter(([message]) => message === 'db.transaction.tenant_changed');
    } finally {
      warn.mockRestore();
    }
  };

  test('it runs as it did, and is said once, with what the next major does', async () => {
    const lines = await said(async () => {
      expect((await nested(STAFF, A)).answer).toBe('ran');
      expect((await nested(A, B)).answer).toBe('ran');
    });
    expect(lines).toHaveLength(1);
    const fields = lines[0]?.[1];
    expect(fields).toMatchObject({ code: 'X_DB_TENANT_CHANGED' });
    expect(String(fields?.['cause'])).toContain('34.0.0 refuses it');
    expect(JSON.stringify(fields)).not.toContain('org-a');
  });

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
