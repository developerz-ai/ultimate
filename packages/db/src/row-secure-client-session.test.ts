// Which raw statements turn `rowSecureClientWithReach`'s skipping off for good: one that may change
// how its session resolves a name (a temporary relation, a `search_path`) does, one that only
// reads or writes rows does not. Judged by the next repository read of an open table: alone, or
// framed. The live proof on Postgres is row-secure-client.live.test.ts.

import { afterEach, describe, expect, test } from 'bun:test';
import { installLogSink } from '@ultimat3/core';
import { withStatementAttribution } from './attribution';
import { recordingClient } from './fake';
import { rowSecureClientWithReach } from './row-secure-client';
import type { RowSecurityReach } from './row-security-reach';
import { raw } from './sql';
import { setTransactionSettings } from './transaction-settings';

const READING: RowSecurityReach = {
  open: new Set(['plans']),
  guarded: new Set(),
  typesRunCode: false,
};

const OPEN_READ = 'select id from plans';

/** Whether the repository read of an open table sent after `statement` was framed. */
async function framedAfter(statement: string): Promise<boolean> {
  const inner = recordingClient();
  const client = rowSecureClientWithReach(inner, () => READING);
  await client.execute(raw(statement));
  const before = inner.texts.length;
  await withStatementAttribution('plans', 'findMany', () => client.query(raw(OPEN_READ)));
  return inner.texts.slice(before)[0] !== OPEN_READ;
}

afterEach(() => {
  setTransactionSettings(undefined);
});

describe('rowSecureClientWithReach · a statement that may change its session', () => {
  test.each([
    ['a procedure call', 'call shadow()'],
    ['a do block spelling nothing temporary', 'do $$ begin perform 1; end $$'],
    ['an app function in a read', 'select make_shadow()'],
    ['an app function in a write', 'insert into plans (id) values (make_id())'],
    ['a schema-qualified call', 'insert into plans (id) select public.next_id()'],
    ['a session setting', 'select set_config($1, $2, false)'],
    ['a set', 'set search_path = app, public'],
    ['a reset', 'reset all'],
    ['DDL', 'create view plans_v as select 1'],
    ['a temporary relation', 'create temp table scratch (id int)'],
  ])('%s turns the skipping off', async (_, statement) => {
    setTransactionSettings(() => ({ 'x.tenant': 'a' }));
    expect(await framedAfter(statement)).toBe(true);
  });

  test.each([
    ['a write', 'insert into plans (id) values ($1)'],
    ['a write calling a built-in', 'update plans set at = now(), id = nextval($1) where id = $2'],
    [
      'a wake',
      'with woke as (update plans set at = now() returning id) select pg_notify($1, id::text) from woke',
    ],
    ['an advisory lock', 'select pg_advisory_xact_lock(hashtextextended($1, 0))'],
    ['a set local', 'set local lock_timeout = 100'],
    ['a copy', 'copy plans (id) from stdin'],
    ['an alias column list', 'insert into plans (id) select u.id from unnest($1::int[]) as u(id)'],
    ['a refresh', 'refresh materialized view concurrently plans_stats'],
    ['an upsert', 'insert into plans (id) values ($1) on conflict (id) do update set at = now()'],
    ['an update of a row', 'update plans set (id, at) = ($1, now()) where id = $2'],
    ['an ordered aggregate', 'select percentile_cont(0.5) within group (order by n) from plans'],
    [
      'grouping sets',
      'select a, b from plans group by grouping sets ((a), (b)), rollup (a), cube (b)',
    ],
    [
      'a CTE naming its columns',
      'with recursive tree (id) as (select id from plans) select id from tree',
    ],
    ['a materialized CTE', 'with p as not materialized (select id from plans) select id from p'],
    ['a cast to a sized type', 'select n::numeric(10, 2), name::varchar(20) from plans'],
    ['a hash of a uuid', 'select sum(uuid_hash_extended(id, 0)) from plans'],
    ['rows from json', 'select r.id from jsonb_to_recordset($1::jsonb) as r(id uuid)'],
    ['the elements of json', 'select e from jsonb_array_elements_text($1::jsonb) e'],
  ])('%s leaves it on', async (_, statement) => {
    setTransactionSettings(() => ({ 'x.tenant': 'a' }));
    expect(await framedAfter(statement)).toBe(false);
  });

  test('the first statement that turns it off is logged, once, by name and never by text', async () => {
    setTransactionSettings(() => ({ 'x.tenant': 'a' }));
    const lines: string[] = [];
    const release = installLogSink((line) => lines.push(line));
    try {
      const client = rowSecureClientWithReach(recordingClient(), () => READING);
      await client.execute(raw("update plans set name = 'secret' where id = lower($1)"));
      expect(lines).toEqual([]);
      await client.execute(raw("select make_shadow('secret')"));
      await client.execute(raw('select make_other()'));
    } finally {
      release();
    }
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('db.row_security_skip_ended');
    expect(lines[0]).toContain('make_shadow');
    expect(lines[0]).not.toContain('secret');
  });

  test('past the cap on distinct names called, the skipping is off for good', async () => {
    setTransactionSettings(() => ({ 'x.tenant': 'a' }));
    const inner = recordingClient();
    const client = rowSecureClientWithReach(inner, () => READING);
    for (let n = 0; n <= 256; n += 1) {
      await withStatementAttribution('plans', 'findMany', () =>
        client.query(raw(`select id from plans p${n}(id)`)),
      );
    }
    const before = inner.texts.length;
    await withStatementAttribution('plans', 'findMany', () => client.query(raw(OPEN_READ)));
    expect(inner.texts.slice(before)[0]).not.toBe(OPEN_READ);
  });
});
