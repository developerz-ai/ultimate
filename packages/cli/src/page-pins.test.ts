// The pins a rendered document stamps: every registered action and query that declares
// `http: { path }`, by name — and nothing at all for an app that pins none.

import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { action, resetActions } from '@ultimat3/action';
import { registerAction } from '@ultimat3/action/loader';
import { allow } from '@ultimat3/policy';
import { from, query, resetQueries } from '@ultimat3/query';
import { registerQuery } from '@ultimat3/query/loader';
import { t } from '@ultimat3/schema';
import { servedPins } from './page-pins';

afterEach(() => {
  resetActions();
  resetQueries();
});

const write = (http?: { path: string; method: 'PUT' }) =>
  action({
    input: t.object({ id: t.string }),
    output: t.object({ ok: t.boolean }),
    policy: allow('order:refund'),
    ...(http === undefined ? {} : { http }),
    handle: () => ({ ok: true }),
  });

const read = (http?: { path: string }) =>
  query({
    input: t.object({ id: t.string }),
    policy: allow('order:read'),
    ...(http === undefined ? {} : { http }),
    sql: ({ id }) => from<{ id: string }>('orders', []).where({ id }).orderBy('id'),
  });

describe('servedPins', () => {
  test('an app that pins nothing has no pins to stamp', () => {
    registerAction('likePost', write());
    registerQuery('listOrders', read());
    expect(servedPins()).toEqual({ actions: {}, queries: {} });
  });

  test('every pinned action and query, by its registered name, with the action verb', () => {
    registerAction('likePost', write());
    registerAction('refundOrder', write({ path: '/orders/:id/refund', method: 'PUT' }));
    registerQuery('orderById', read({ path: '/orders/:id' }));
    expect(servedPins()).toEqual({
      actions: { refundOrder: { path: '/orders/:id/refund', method: 'PUT' } },
      queries: { orderById: '/orders/:id' },
    });
  });

  // Every document asks. A descriptor is both schemas converted to JSON Schema, and only the name
  // was read off it: 17 % of a page's CPU on 51 actions, growing with the app.
  test('no descriptor is built to answer', () => {
    const pinned = registerAction('refundOrder', write({ path: '/orders/:id', method: 'PUT' }));
    const listed = registerQuery('orderById', read({ path: '/orders/:id' }));
    const describes = [spyOn(pinned, 'describe'), spyOn(listed, 'describe')];
    servedPins();
    expect(describes.map((spy) => spy.mock.calls.length)).toEqual([0, 0]);
  });

  // `x dev` re-registers and a test registers afresh, in one process: the answer is the registry's
  // now, or a page posts to a path nothing serves.
  test('a path registered afresh is the next answer', () => {
    registerAction('refundOrder', write({ path: '/orders/:id/refund', method: 'PUT' }));
    registerQuery('orderById', read({ path: '/orders/:id' }));
    servedPins();
    resetActions();
    resetQueries();
    registerAction('refundOrder', write({ path: '/refunds/:id', method: 'PUT' }));
    registerQuery('orderById', read({ path: '/order/:id' }));
    expect(servedPins()).toEqual({
      actions: { refundOrder: { path: '/refunds/:id', method: 'PUT' } },
      queries: { orderById: '/order/:id' },
    });
  });
});
