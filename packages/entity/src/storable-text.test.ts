// A title cut mid-emoji is stored, read back and looked up as Postgres holds it, `Hi \uFFFD`, by the
// memory driver too; and it is said once, with the cut that keeps the character whole.
import { afterAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { logger } from '@ultimat3/core';
import { t } from '@ultimat3/schema';
import { enumerated, text, url, uuid } from './columns';
import { memoryDriver } from './database';
import { entity } from './entity';
import { database } from './index';
import { clearRegistry } from './registry';
import { asStored, hasNul, resetHalfCharacterNotice } from './storable-text';

beforeEach(() => resetHalfCharacterNotice());
afterAll(() => {
  clearRegistry();
  resetHalfCharacterNotice();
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

  test('is said once per process, never with the value, and the fix keeps whole characters', () => {
    const warn = spyOn(logger, 'warn');
    try {
      text().$parse(CUT);
      text().$parse(CUT);
      expect(warn.mock.calls.map((call) => call[0])).toEqual(['entity.text.half_character']);
      expect(JSON.stringify(warn.mock.calls)).not.toContain('Hi ');
      expect(JSON.stringify(warn.mock.calls)).toContain('[...value].slice(0, 80)');
    } finally {
      warn.mockRestore();
    }
    expect(text().$parse([...'Hi 👋'].slice(0, 4).join(''))).toBe('Hi 👋');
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
