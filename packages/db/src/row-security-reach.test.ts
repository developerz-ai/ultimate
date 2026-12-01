// What a bare statement under row security is judged by: framed unless it is a plain `select` of
// tables the catalog listed as open and names nothing guarded. Every "framed" case below is one a
// wrong answer would send bare, so the failure cases lead.

import { describe, expect, test } from 'bun:test';
import { type RowSecurityReach, reachesRowSecurity } from './row-security-reach';

const REACH: RowSecurityReach = {
  open: new Set(['x_users', 'profiles', 'countries']),
  guarded: new Set(['posts', 'members', 'post_feed', 'visible_posts']),
  typesRunCode: false,
};

const framed = (text: string): boolean => reachesRowSecurity(text, REACH);

describe('reachesRowSecurity', () => {
  test('no catalog read: every statement is framed, as before', () => {
    expect(reachesRowSecurity('select id from x_users', undefined)).toBe(true);
  });

  test('a read of a guarded table, alone or joined to an open one, is framed', () => {
    expect(framed('select * from "posts" where "id" = $1')).toBe(true);
    expect(framed('select * from x_users u join posts p on p.author = u.id')).toBe(true);
    expect(framed('select * from x_users, public.posts')).toBe(true);
    expect(framed('select (select count(*) from members) from x_users')).toBe(true);
  });

  test('a table the catalog never listed is framed: it may carry a policy since', () => {
    expect(framed('select * from new_table')).toBe(true);
    expect(framed('select * from x_users join new_table on true')).toBe(true);
  });

  test('a guarded name the table reader cannot place still frames the statement', () => {
    // After a join's condition the comma list is not read as a table position.
    expect(framed('select * from x_users a join profiles b on a.id = b.id, members c')).toBe(true);
    expect(framed('select visible_posts(u) from x_users u')).toBe(true);
    expect(framed('select u.post_feed from x_users u')).toBe(true);
  });

  test('an app operator frames everything: `nullif`, `in` or a sort runs one unspelled', () => {
    const operating = { ...REACH, typesRunCode: true };
    expect(reachesRowSecurity('select nullif(a, b) from x_users', operating)).toBe(true);
    expect(reachesRowSecurity('select * from x_users where a <~> b', operating)).toBe(true);
  });

  test('a setting read, or SQL run from text, is framed', () => {
    expect(framed("select current_setting('x.tenant') from x_users")).toBe(true);
    expect(framed("select query_to_xml('select * from posts', true, true, '') from x_users")).toBe(
      true,
    );
  });

  test('a call off the pure list is framed: it may run SQL or read a setting', () => {
    expect(framed("select ts_stat('select body from posts') from x_users")).toBe(true);
    expect(framed('select my_report(id) from x_users')).toBe(true);
    expect(framed('select public.lower(name) from x_users')).toBe(true);
    expect(framed('select lower (name), coalesce(a, b) from x_users where id = any($1)')).toBe(
      false,
    );
  });

  test('an app cast implemented in SQL frames every bare statement: a cast names no function', () => {
    const casting = { ...REACH, typesRunCode: true };
    expect(reachesRowSecurity('select id::app_enum from x_users', casting)).toBe(true);
    expect(reachesRowSecurity('select to_json(u) from x_users u', casting)).toBe(true);
    expect(reachesRowSecurity('select id from x_users', casting)).toBe(true);
  });

  test('a long run of doubled quotes is read once, in linear time', () => {
    const quotes = '""'.repeat(50_000);
    const started = performance.now();
    expect(framed(`select "${quotes}"(1) from x_users`)).toBe(true);
    expect(framed(`select "${quotes}" from x_users`)).toBe(false);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  test('a name outside ASCII is framed: the readers would cut it short', () => {
    expect(framed('select café() from x_users')).toBe(true);
    expect(framed('select * from "x_üsers"')).toBe(true);
    expect(framed("select * from x_users where name = 'café'")).toBe(false);
  });

  test('a write, a locking read, a CTE, or no table at all is framed', () => {
    expect(framed('update x_users set name = $1')).toBe(true);
    expect(framed('insert into profiles values ($1)')).toBe(true);
    expect(framed('select * from x_users for update')).toBe(true);
    expect(framed('with a as (select * from x_users) select * from a')).toBe(true);
    expect(framed('table x_users')).toBe(true);
    expect(framed('select 1')).toBe(true);
    expect(framed('select nextval($1) from x_users')).toBe(true);
  });

  test('a name in a literal or a comment neither frames nor hides a table', () => {
    expect(framed("select * from x_users where note = 'posts'")).toBe(false);
    expect(framed('select * from x_users -- from posts')).toBe(false);
    expect(framed("select * from x_users where a = 'x' /* */ and b in (select 1 from posts)")).toBe(
      true,
    );
  });

  test('a plain read of open tables goes bare', () => {
    expect(framed('select "id", "email" from "x_users" where "id" = $1 limit 1')).toBe(false);
    expect(framed('select * from x_users u join profiles p on p.user_id = u.id')).toBe(false);
    expect(framed('SELECT count(*) FROM countries')).toBe(false);
  });
});
