// Single responsibility: the row a rule decides about is the row that was read, the object itself.
// What a read has to say about the rule beside that (a column its rows lack) changes no verdict, and
// is no decision of its own.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { ctxOf, resetInstrumentation, subscribe, userActor } from '@ultimat3/core';
import type { Policy } from '@ultimat3/policy';
import { can, scoped } from '@ultimat3/policy';
import { t } from '@ultimat3/schema';
import type { QueryPolicy } from './policy-gate';
import { queryRowAdmitted } from './policy-gate';
import { ROW_COLUMN_UNSELECTED, resetPolicyWarnings } from './policy-warnings';
import { query } from './query';
import { runQuery } from './read';
import { registerQuery, resetQueries } from './registry';
import { RowTally } from './row-tally';
import { from } from './source';

interface Draft {
  readonly id: string;
  readonly ownerId: string;
}
const ROWS: readonly Draft[] = [
  { id: 'd1', ownerId: 'other' },
  { id: 'd2', ownerId: 'me' },
  { id: 'd3', ownerId: 'me' },
];
const ctx = ctxOf({
  actor: { ...userActor({ id: 'me', orgId: 'org-a' }), permissions: ['post:read'] },
});
const idsOf = (rows: readonly object[]) => rows.map((row) => (row as Draft).id);

let decisions = 0;
let unselected: string[] = [];
beforeEach(() => {
  resetQueries();
  resetPolicyWarnings();
  decisions = 0;
  unselected = [];
  subscribe('policy.decision', () => {
    decisions += 1;
  });
  subscribe('log.record', ({ payload }) => {
    if (payload.message === ROW_COLUMN_UNSELECTED) {
      unselected.push(String(payload.fields?.['column']));
    }
  });
});
afterEach(() => resetInstrumentation());

const drafts = (policy: Policy<unknown, Draft>, live: boolean) =>
  registerQuery(
    'drafts',
    query({
      input: t.object({}),
      policy,
      live,
      sql: () => from<Draft>('drafts', ROWS).orderBy('id').limit(10),
    }),
  );

describe('a rule that knows rows by the object', () => {
  const closed = new WeakSet<object>(ROWS.slice(0, 2));
  const open = can<unknown, Draft>('post:read', ({ row }) => row === null || !closed.has(row));

  test('refuses them on a live read', async () => {
    expect(idsOf(await runQuery(drafts(open, true), {}, { ctx }))).toEqual(['d3']);
  });

  test('refuses them on a scoped read', async () => {
    const target = drafts(
      scoped(open, () => []),
      false,
    );
    expect(idsOf(await runQuery(target, {}, { ctx }))).toEqual(['d3']);
  });

  test('refuses them to a gate that asks about one row', () => {
    const subject = { actor: ctx.actor, input: {}, ctx, query: 'drafts' };
    const asked = ROWS.map((row) =>
      queryRowAdmitted(open as QueryPolicy, { ...subject, row }, 'live'),
    );
    expect(asked).toEqual([false, false, true]);
  });
});

describe('a column no row carries', () => {
  type Note = Draft & { readonly hidden?: boolean; readonly tags?: readonly string[] };
  const subject = { actor: ctx.actor, input: {}, ctx, query: 'notes' };
  const askAll = (policy: Policy<unknown, Note>) => {
    const tally = new RowTally();
    return ROWS.map((row) =>
      queryRowAdmitted(policy as QueryPolicy, { ...subject, row }, 'live', tally),
    );
  };

  test('is told of where the rule reads it for the rows it admits alone', () => {
    const mineOpen = can<unknown, Note>(
      'post:read',
      ({ actor, row }) => row === null || (row.ownerId === actor?.id && row.hidden !== true),
    );
    expect(askAll(mineOpen)).toEqual([false, true, true]);
    expect(unselected).toEqual(['hidden']);
  });

  test('and where it reads it for the rows it refuses alone', () => {
    const mineOrOpen = can<unknown, Note>(
      'post:read',
      ({ actor, row }) => row === null || row.ownerId === actor?.id || row.hidden === false,
    );
    expect(askAll(mineOrOpen)).toEqual([false, true, true]);
    expect(unselected).toEqual(['hidden']);
  });

  test('and where the rule throws for want of it', () => {
    const tagged = can<unknown, Note>(
      'post:read',
      ({ row }) => row === null || (row.tags as readonly string[]).includes('open'),
    );
    expect(askAll(tagged)).toEqual([false, false, false]);
    expect(unselected).toEqual(['tags']);
  });

  test('and a row that lets nobody look at it is served as the rule said', () => {
    const [, mine] = ROWS;
    if (mine === undefined) return expect.unreachable('a row of mine');
    const shy = new Proxy(mine, {
      getPrototypeOf: () => Reflect.get(Object(undefined), 'of').kind,
    });
    expect(() => Object.getPrototypeOf(shy)).toThrow(TypeError);
    const own = can<unknown, Draft>('post:read', ({ row }) => row === null || row.ownerId === 'me');
    const subject = { query: 'drafts', input: {}, actor: ctx.actor, ctx, row: shy };
    expect(queryRowAdmitted(own, subject, 'http', new RowTally())).toBe(true);
    expect(unselected).toEqual([]);
  });

  test('is looked for with no decision made: each row is decided about once', async () => {
    const open = can<unknown, Note>('post:read', ({ row }) => row === null || row.hidden !== true);
    askAll(open);
    expect(unselected).toEqual(['hidden']);
    expect(decisions).toBe(ROWS.length);
  });
});
