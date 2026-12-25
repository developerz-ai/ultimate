// Text Postgres does not hold as sent is refused where the value is parsed, on every path a row
// takes: a title cut mid-emoji was stored as `Hi \uFFFD` in production and as written in memory.
import { afterAll, describe, expect, test } from 'bun:test';
import { t } from '@ultimat3/schema';
import { enumerated, text, url, uuid } from './columns';
import { arrayOf } from './columns-data';
import { memoryDriver } from './database';
import { entity } from './entity';
import { database } from './index';
import { clearRegistry } from './registry';
import { isStorableText } from './storable-text';

afterAll(() => clearRegistry());

const CUT = 'Hi 👋'.slice(0, 4);

describe('a string cut mid-emoji', () => {
  test('is refused by the column, naming the cut that keeps the character whole', () => {
    const parse = (): unknown => text().$parse(CUT);
    expect(parse).toThrow('half of a surrogate pair');
    expect(parse).toThrow('X_INVARIANT_VIOLATED');
    expect(() => text({ max: 10 }).$parse(CUT)).toThrow('half of a surrogate pair');
    expect(() => url().$parse(`https://a.example/${CUT}`)).toThrow('half of a surrogate pair');
    expect(() => arrayOf(text()).$parse(['ok', CUT])).toThrow('half of a surrogate pair');
  });

  test('is no row to a filter, and a range by it names the check to make first', async () => {
    const talks = entity('storable_talks', { columns: { id: uuid().primaryKey(), title: text() } });
    const db = database({ talks }, { driver: memoryDriver() });
    await db.talks.insert({ title: 'Hi \uFFFD' });
    expect(await db.talks.where({ title: CUT }).count()).toBe(0);
    expect(await db.talks.andWhere('title', 'in', ['ok', CUT]).count()).toBe(0);
    expect(await db.talks.andWhere('title', 'like', `${CUT}%`).count()).toBe(0);
    const ranged = await db.talks
      .andWhere('title', 'gte', CUT)
      .count()
      .catch((error: unknown) => error);
    expect(String((ranged as { fix?: unknown }).fix)).toContain('!value.isWellFormed()');
  });

  test('never reaches a row through insert, update or a default', async () => {
    const notes = entity('storable_notes', { columns: { id: uuid().primaryKey(), title: text() } });
    const db = database({ notes }, { driver: memoryDriver() });
    const codeOf = (error: unknown): unknown => (error as { code?: unknown }).code;
    expect(await db.notes.insert({ title: CUT }).catch(codeOf)).toBe('X_INVARIANT_VIOLATED');
    const { id } = await db.notes.insert({ title: 'Hi 👋' });
    expect(await db.notes.update(id, { title: CUT }).catch(codeOf)).toBe('X_INVARIANT_VIOLATED');
    expect((await db.notes.where({ id }).one())?.title).toBe('Hi 👋');
  });

  test('the fix it prints keeps whole characters', () => {
    expect(text().$parse([...'Hi 👋'].slice(0, 4).join(''))).toBe('Hi 👋');
  });
});

test('whole pairs, joiners and every other character are text', () => {
  for (const value of ['👋', '👨‍👩‍👧', '\uFFFD', 'a\tb\n', ''])
    expect(text().$parse(value)).toBe(value);
  expect(enumerated(['👋']).$parse('👋')).toBe('👋');
});

test("the rule agrees with the schema package's own, and with the bytes that reach the server", () => {
  const units = ['a', '\ud83d', '\ude00', '\uFFFD', '👋', '\u0000'];
  for (const first of units)
    for (const second of units)
      for (const third of units) {
        const value = `${first}${second}${third}`;
        const kept = new TextDecoder().decode(new TextEncoder().encode(value)) === value;
        expect([value, isStorableText(value)]).toEqual([value, kept && !value.includes('\u0000')]);
        expect([value, isStorableText(value)]).toEqual([
          value,
          t.string.safeParse(value).issues === undefined,
        ]);
      }
});
