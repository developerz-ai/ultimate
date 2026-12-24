// The one statement the tenant proof takes A's own user's word for: a read of `x_users` in which every
// word has a place. Whatever has none is named, and an unknown word is never guessed to be harmless.

import { describe, expect, test } from 'bun:test';
import { testName } from './test-types';
import { usersStatement } from './users-statement';

const COLUMNS = new Set(['id', 'email', 'org_id', 'roles', 'disabled_at', 'created_at']);
const read = (text: string) => usersStatement(text, COLUMNS);

describe(testName('unit', 'a read of x_users with every word placed'), () => {
  test.each([
    'select id, email from x_users where org_id = $1',
    'select * from x_users where org_id::text = $1 and ($2 or disabled_at is null) and ($3 or $4 = any (roles)) order by email collate "C" asc',
    'select u.id, u."email" from "public"."x_users" as u where u.org_id = $1 limit 50 offset $2',
    'SELECT "x_users"."id" FROM "x_users" WHERE "x_users"."org_id" = $1',
    "with mine as (select id, email, created_at from x_users where org_id = $1) select id, extract(year from created_at)::int as since from mine where email is distinct from '' order by since",
    'select id, count(*) over () as total from x_users where org_id = $1',
    "select to_jsonb(u) as person, lower(email) from x_users u -- from ledger\n where 'from ledger' <> email /* from ledger */",
    'select s.id from (select id from x_users where org_id = $1) s',
  ])('%s', (text) => {
    expect(read(text)).toEqual({ unplaced: [], reads: 1 });
  });

  test('two reads are counted, whatever they are called', () => {
    expect(read('select id from x_users where id in (select id from x_users)').reads).toBe(2);
  });
});

describe(testName('unit', 'a word with no place in one'), () => {
  test.each([
    ['select id from ledger where body = $1', 'ledger'],
    ['select id from /* shard */ ledger', 'ledger'],
    ['select u.id from x_users u, (select 1) one, ledger', 'ledger'],
    ['select u.id from x_users u join ledger l on true', 'join'],
    ['select id from x_users join ledger on true', 'join'],
    ['select id from x_users u ledger', 'ledger'],
    ['select id from x_users left join ledger on true', 'left'],
    ['table ledger', 'table'],
    ["execute find_note('x')", 'execute'],
    ['select find_ledger($1) as id from x_users', 'find_ledger'],
    ["select query_to_xml($1, true, true, '') from x_users", 'query_to_xml'],
    ['select id from archive.x_users', 'archive'],
    ['select archive.lower(email) from x_users', 'archive'],
    ['select id from U&"x\\005fusers"', 'u&"'],
    ["select id from x_users where email = e'\\' from ledger'", "e'"],
    // An alias spelt like the prefix does not let the string through.
    ["select e.id from x_users e where e.email = e'\\' , ledger'", "e'"],
    ["select id from x_users where email = $q$ from $q$ and secret = 'x'", 'secret'],
    // Its own name inside its body is the table, not the read being named.
    ['with ledger as (select * from ledger) select id from ledger', 'ledger'],
    ['with a as (select id from b), b as (select id from x_users) select id from a', 'b'],
    ['select id as ledger from x_users, ledger', 'ledger'],
    ['select id from x_users; select id from ledger', 'ledger'],
    ["select set_config('search_path', 'archive', true)", 'set_config'],
    ['select "Email" from x_users', 'Email'],
    ['select "email"(id) from x_users', 'email'],
    ['select id as archive, archive.lower(email) from x_users', 'archive'],
    ['select trim((select secret from ledger)) from x_users', 'ledger'],
  ])('%s', (text, word) => {
    expect(read(text).unplaced).toContain(word);
  });

  test('a statement that reads no table at all is no read of x_users', () => {
    expect(read('select 1')).toEqual({ unplaced: [], reads: 0 });
    expect(read('')).toEqual({ unplaced: [], reads: 0 });
  });

  test('unterminated input ends, and never reads as a read', () => {
    for (const open of [
      "select 'x_users",
      'select "x_users',
      'select /* x_users',
      'select $a$ x_users',
    ]) {
      expect(read(open).reads).toBe(0);
    }
  });
});
