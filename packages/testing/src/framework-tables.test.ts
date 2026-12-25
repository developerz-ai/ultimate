// Which framework tables a statement names, read off its SQL: what it reads, updates or deletes
// from, never what it only inserts into, and never the framework's own counters and ledgers.

import { describe, expect, test } from 'bun:test';
import { frameworkTablesIn } from './framework-tables';
import { testName } from './test-types';

describe(testName('unit', 'framework tables in a statement'), () => {
  test.each([
    ['select * from x_users where id = $1', ['x_users']],
    ['select * from "x_users" u', ['x_users']],
    ['SELECT 1 FROM public.X_USERS', ['x_users']],
    ['select 1 from posts p, x_sessions s where s.user_id = p.author_id', ['x_sessions']],
    [
      'select s.id from x_sessions s left join x_users u on u.id = s.user_id',
      ['x_sessions', 'x_users'],
    ],
    ['update x_users set disabled_at = now() where id = $1', ['x_users']],
    ['delete from x_sessions where user_id = $1', ['x_sessions']],
    ['insert into x_audit (id) values ($1)', []],
    ['insert into "public"."x_audit" (id) values ($1)', []],
    [
      'insert into x_error_groups (id) values ($1) on conflict (id) do update set seen = x_error_groups.seen + 1',
      [],
    ],
    ['insert into archive select id from x_users', ['x_users']],
    // It writes the table and reads it too: what it read is somebody's.
    ['insert into x_users (id) select id from x_users where org_id = $1', ['x_users']],
    ["select id from x_users where email <> 'insert into x_users'", ['x_users']],
    ['select id from x_users -- never insert into x_users', ['x_users']],
    [
      'with made as (insert into public.x_users (id) values ($1) returning id) select id from made',
      [],
    ],
    ['select x_users, max_x_offset from posts', []],
    ['select tokens from x_rate_limit where key = $1', []],
    ['select s.id from x_sessions s, x_meter m', ['x_sessions']],
    ['select 1', []],
  ] as const)('%s', (text, names) => {
    expect(frameworkTablesIn(text)).toEqual([...names]);
  });
});
