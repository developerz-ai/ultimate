// The proof a drop rests on (#1886): a name of a template's shape and a mark that says it, together.
// Everything here that is `undefined` or `false` is a database nothing may touch.

import { describe, expect, test } from 'bun:test';
import { markText } from './template-db-fixture';
import {
  identifier,
  isTemplateName,
  literal,
  markSql,
  readMark,
  templateFamily,
} from './template-db-mark';

const NAME = 'shop_test_3f9a1c2b';
const FIELDS = {
  name: NAME,
  oid: '16384',
  server: '7723042202633117734',
  used: '2026-12-25T10:00:00Z',
};

describe('unit · template-db · the family of a template', () => {
  test('is its name with the hash of the migrations folded, wherever the app put it', () => {
    expect(templateFamily('shop_test_3f9a1c2b')).toBe('shop_test_*');
    expect(templateFamily('shop_test_c41d7e90')).toBe('shop_test_*');
    expect(templateFamily('shop_3f9a1c2b_admin')).toBe('shop_*_admin');
    const sha256 = new Bun.CryptoHasher('sha256').update('migrations').digest('hex');
    expect(templateFamily(`shop-${sha256}`)).toBe('shop-*');
    expect(templateFamily(`shop-${sha256.slice(0, 16)}`)).toBe('shop-*');
  });

  test('no word, number or date a person types is a hash: hex enough, but it never keeps switching', () => {
    const typed = [
      // Dates: digits alone, with a time, and with the two months whose names are hex.
      '20261220',
      '20261225101500',
      '1feb2026',
      '20dec2026',
      '2026dec20',
      // Words, a word and a number, and two words.
      'deadbeef',
      'defaced',
      'facade2026',
      '2026decade',
      'abcd1234',
      'face2face',
    ];
    for (const part of typed) expect(templateFamily(`shop_test_${part}`)).toBe(`shop_test_${part}`);
    // Too short to tell, and no hex at all.
    for (const part of ['a1b2c3d', 'v1w2x3y4z5']) {
      expect(templateFamily(`shop_${part}`)).toBe(`shop_${part}`);
    }
  });

  test('keeps two apps, two suites and a name with no hash apart', () => {
    const names = ['shop_test_3f9a1c2b', 'crm_test_3f9a1c2b', 'shop_admin_3f9a1c2b', 'shop_test'];
    expect(new Set(names.map(templateFamily)).size).toBe(4);
    expect(templateFamily('ultimate_test_template')).toBe('ultimate_test_template');
  });

  test('a name a person may work in is no template name', () => {
    for (const name of ['app_dev', 'shop', 'postgres', 'crm_20261220', 'contest_app']) {
      expect(isTemplateName(name), name).toBe(false);
    }
    for (const name of ['ultimate_test_template', 'shop-tpl', 'shop_tests', NAME]) {
      expect(isTemplateName(name), name).toBe(true);
    }
  });
});

describe('unit · template-db · a mark', () => {
  const { server } = FIELDS;
  const row = { name: NAME, oid: '16384', server, mark: markText(FIELDS) };

  test('is read back with its time, and written back as it was read', () => {
    const mark = readMark(row);
    expect(mark).toEqual({
      name: NAME,
      oid: '16384',
      server,
      used: '2026-12-25T10:00:00Z',
      usedMs: Date.UTC(2026, 11, 25, 10),
    });
    expect(mark && markSql(mark)).toBe(`COMMENT ON DATABASE "${NAME}" IS '${row.mark}'`);
  });

  test('a later version may add a field', () => {
    const wider = markText({ ...FIELDS, branch: 'main' } as typeof FIELDS);
    expect(readMark({ ...row, mark: wider })?.name).toBe(NAME);
  });

  test('proves nothing on another database, under another name, or in any other text', () => {
    const cases: readonly (readonly [string, Partial<typeof row> | { mark: unknown }])[] = [
      ['no comment', { mark: null }],
      ['somebody’s own', { mark: 'keep: the demo data' }],
      ['a renamed database', { name: 'shop_test_a07b5d1e' }],
      ['a copy, its name rewritten in the mark as well', { oid: '16385' }],
      ['the first database of another fresh server', { server: '7723042205410263075' }],
      ['no oid', { mark: markText({ ...FIELDS, oid: undefined } as never) }],
      ['no template name', { name: 'app_dev', mark: markText({ ...FIELDS, name: 'app_dev' }) }],
      ['not JSON', { mark: 'ultimate:test-template:{' }],
      ['no object', { mark: 'ultimate:test-template:null' }],
      ['no server', { mark: markText({ ...FIELDS, server: undefined } as never) }],
      ['a server that does not say who it is', { server: undefined as never }],
      ['no time', { mark: markText({ ...FIELDS, used: undefined } as never) }],
      ['a time of another shape', { mark: markText({ ...FIELDS, used: '2026-12-25' }) }],
      ['a time that is none', { mark: markText({ ...FIELDS, used: '2026-13-45T10:00:00Z' }) }],
    ];
    for (const [why, change] of cases) expect(readMark({ ...row, ...change }), why).toBeUndefined();
  });

  test('names are quoted, so one with a quote in it is still one name', () => {
    expect(identifier('a"b')).toBe('"a""b"');
    expect(literal("a'b")).toBe("'a''b'");
    expect(literal("a\\'b")).toBe("E'a\\\\''b'");
  });
});
