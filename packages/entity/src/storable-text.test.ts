// A title cut mid-emoji is stored, read back and looked up as Postgres holds it, `Hi \uFFFD`, by the
// memory driver too; and it is said once, with the cut that keeps the character whole.
import { afterAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { logger } from '@ultimat3/core';
import { t } from '@ultimat3/schema';
import { enumerated, newId, text, url, uuid } from './columns';
import { arrayOf } from './columns-data';
import { memoryDriver } from './database';
import { entity } from './entity';
import { database } from './index';
import { clearRegistry } from './registry';
import { asStored, hasNul, resetHalfCharacterNotices } from './storable-text';

beforeEach(resetHalfCharacterNotices);
afterAll(() => {
  clearRegistry();
  resetHalfCharacterNotices();
});

const CUT = 'Hi 👋'.slice(0, 4);
const STORED = 'Hi \uFFFD';

describe('a string cut mid-emoji', () => {
  test('is the text the server stores for it', () => {
    expect(text().$parse(CUT)).toBe(STORED);
    expect(text({ max: 4 }).$parse(CUT)).toBe(STORED);
    expect(url().$parse(`https://a.example/${CUT}`)).toBe(`https://a.example/${STORED}`);
  });

  test('reads back so through insert and update, and the string that wrote it finds it', async () => {
    const notes = entity('storable_notes', { columns: { id: uuid().primaryKey(), title: text() } });
    const db = database({ notes }, { driver: memoryDriver() });
    const { id, title } = await db.notes.insert({ title: CUT });
    expect(title).toBe(STORED);
    expect(await db.notes.where({ title: CUT }).count()).toBe(1);
    expect(await db.notes.andWhere('title', 'like', `${CUT}%`).count()).toBe(1);
    expect((await db.notes.update(id, { title: `${CUT}!` })).title).toBe(`${STORED}!`);
    expect(await db.notes.where({ title: CUT }).count()).toBe(0);
  });

  test('the cut the warning names keeps the character whole', () => {
    expect(text().$parse([...'Hi 👋'].slice(0, 4).join(''))).toBe('Hi 👋');
  });
});

describe('what is said of it: once per column and place, never with the value', () => {
  const talks = entity('storable_talks', {
    columns: { id: uuid().primaryKey(), title: text(), tags: arrayOf(text()), note: text() },
  });
  /** `[column, cause]` of every warning `work` wrote. */
  const saidBy = async (work: () => unknown): Promise<readonly (readonly [string, string])[]> => {
    const warn = spyOn(logger, 'warn');
    try {
      await work();
      const said = warn.mock.calls.filter(([message]) => message === 'entity.text.half_character');
      expect(JSON.stringify(said)).not.toContain('Hi ');
      return said.map(([, fields]) => {
        expect(fields?.['fix']).toStartWith("[...value].slice(0, 80).join('')");
        return [String(fields?.['column']), String(fields?.['cause'])] as const;
      });
    } finally {
      warn.mockRestore();
    }
  };
  const row = (over: object) => ({ id: newId(), title: 'ok', tags: ['ok'], note: 'ok', ...over });

  test('a row and a patch name the column, and what 34.0.0 does', async () => {
    const said = await saidBy(() => {
      talks.$parse(row({ title: CUT }));
      talks.$parse(row({ title: CUT, tags: ['ok', CUT] }));
      talks.$parsePatch({ note: CUT });
      talks.$parse(row({}));
    });
    expect(said.map(([column]) => column)).toEqual([
      'storable_talks.title',
      'storable_talks.tags',
      'storable_talks.note',
    ]);
    for (const [, cause] of said) expect(cause).toContain('34.0.0 refuses it');
  });

  test('a view of a text the handler cut names it too', async () => {
    const said = await saidBy(() => talks.$view(['title'])['~standard'].validate({ title: CUT }));
    expect(said.map(([column]) => column)).toEqual(['storable_talks.title']);
  });

  test('a filter names it apart: 34.0.0 finds no row by it', async () => {
    const db = database({ talks }, { driver: memoryDriver() });
    const said = await saidBy(async () => {
      await db.talks.insert({ title: STORED, tags: [], note: STORED });
      expect(await db.talks.where({ title: CUT }).count()).toBe(1);
      expect(await db.talks.where({ title: CUT }).count()).toBe(1);
      expect(await db.talks.andWhere('note', 'like', `${CUT}%`).count()).toBe(1);
    });
    expect(said.map(([column]) => column)).toEqual(['storable_talks.title', 'storable_talks.note']);
    resetHalfCharacterNotices();
    const listed = await saidBy(async () => {
      expect(await db.talks.andWhere('title', 'in', ['ok', CUT]).count()).toBe(1);
    });
    expect(listed.map(([column]) => column)).toEqual(['storable_talks.title']);
    for (const [, cause] of said) expect(cause).toContain('34.0.0 finds no row');
  });

  test('nothing of whole text, a refused NUL or a filter a NUL makes empty', async () => {
    const db = database({ talks }, { driver: memoryDriver() });
    const said = await saidBy(async () => {
      talks.$parse(row({ title: 'Hey 👋' }));
      expect(() => talks.$parse(row({ title: 'a\u0000' }))).toThrow('X_INVARIANT_VIOLATED');
      await db.talks.insert({ title: 'ok', tags: [], note: 'ok' });
      await db.talks.where({ title: 'a\u0000' }).count();
      await db.talks.andWhere('title', 'like', '👋%').count();
    });
    expect(said).toEqual([]);
  });
});

test('whole pairs, joiners and every other character are text', () => {
  for (const value of ['👋', '👨‍👩‍👧', '\uFFFD', 'a\tb\n', ''])
    expect(text().$parse(value)).toBe(value);
  expect(enumerated(['👋']).$parse('👋')).toBe('👋');
});

test('the wire refuses what a column refuses or would store as another string', () => {
  for (const value of ['ok', '😀', 'a\u0000', '\ud83d', 'x\ude00', '\ud83d\ud83d\ude00']) {
    const asSent = !hasNul(value) && asStored(value) === value;
    expect([value, asSent]).toEqual([value, t.string.safeParse(value).issues === undefined]);
  }
});

test('what is stored is what the encoder makes of it, the bytes that reach the server', () => {
  const units = ['a', '\ud83d', '\ude00', '\uFFFD', '👋'];
  for (const first of units)
    for (const second of units)
      for (const third of units) {
        const value = `${first}${second}${third}`;
        expect(asStored(value)).toBe(new TextDecoder().decode(new TextEncoder().encode(value)));
      }
});
