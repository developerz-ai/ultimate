// The catalog merge: every key either side added survives, and two wordings of one key do not.

import { describe, expect, test } from 'bun:test';
import { mergeCatalogText } from './merge-driver-catalog';

const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

describe('unit · mergeCatalogText', () => {
  const base = json({ a: { x: 'X' } });

  test('both sides add keys under one parent: all kept, sorted, either direction', () => {
    const ours = json({ a: { beta: 'B', x: 'X' } });
    const theirs = json({ a: { alpha: 'A', x: 'X' } });
    const expected = json({ a: { alpha: 'A', beta: 'B', x: 'X' } });
    expect(mergeCatalogText(base, ours, theirs)).toBe(expected);
    expect(mergeCatalogText(base, theirs, ours)).toBe(expected);
  });

  test('one side rewording and the other adding is no conflict', () => {
    expect(mergeCatalogText(base, json({ a: { x: 'Y' } }), json({ a: { n: 'N', x: 'X' } }))).toBe(
      json({ a: { n: 'N', x: 'Y' } }),
    );
  });

  test('a key one side deleted stays deleted', () => {
    expect(mergeCatalogText(base, json({ a: {} }), json({ a: { x: 'X', y: 'Y' } }))).toBe(
      json({ a: { y: 'Y' } }),
    );
  });

  test('two wordings of one key are a conflict', () => {
    expect(
      mergeCatalogText(base, json({ a: { x: 'Y' } }), json({ a: { x: 'Z' } })),
    ).toBeUndefined();
  });

  test('deleted on one side, reworded on the other is a conflict', () => {
    expect(mergeCatalogText(base, json({ a: {} }), json({ a: { x: 'Z' } }))).toBeUndefined();
  });

  test('a side that is not JSON falls through to the text merge', () => {
    expect(mergeCatalogText(base, '<<<<<<< HEAD\n', base)).toBeUndefined();
  });

  test('a hand-grouped catalog keeps its order, the new key after it', () => {
    const grouped = json({ z: '1', a: '2' });
    expect(mergeCatalogText(grouped, json({ z: '1', a: '2', m: '3' }), grouped)).toBe(
      json({ z: '1', a: '2', m: '3' }),
    );
  });

  describe('a string keeps the spelling its author gave it', () => {
    const NBSP = '"price": "10\\u00a0€"';
    const EMOJI = '"wave": "\\ud83d\\udc4b hi"';
    const lines = (...entries: string[]): string =>
      `{\n${entries.map((entry) => `  ${entry}`).join(',\n')}\n}\n`;
    const held = lines(NBSP, EMOJI);

    test('on every line neither side changed', () => {
      const ours = lines('"a": "A"', NBSP, EMOJI);
      const theirs = lines(NBSP, EMOJI, '"z": "Z"');
      const merged = lines('"a": "A"', NBSP, EMOJI, '"z": "Z"');
      expect(mergeCatalogText(held, ours, theirs)).toBe(merged);
      expect(mergeCatalogText(held, theirs, ours)).toBe(merged);
    });

    test('on a line one side added or reworded', () => {
      const plain = lines('"price": "10 €"', '"wave": "hi"');
      expect(mergeCatalogText(plain, held, plain)).toBe(held);
      expect(mergeCatalogText(plain, plain, held)).toBe(held);
    });

    test('and a raw character stays raw beside an escaped one', () => {
      const raw = '"raw": "10\u00a0€ \u{1f44b}"';
      const both = lines(NBSP, raw);
      expect(mergeCatalogText(both, both, lines('"a": "A"', NBSP, raw))).toBe(
        lines('"a": "A"', NBSP, raw),
      );
    });

    test('a respelled line is a change, and gives way to a new wording', () => {
      const respelled = lines('"price": "10\u00a0€"', EMOJI);
      expect(mergeCatalogText(held, respelled, held)).toBe(respelled);
      const reworded = lines('"price": "12\\u00a0€"', EMOJI);
      expect(mergeCatalogText(held, respelled, reworded)).toBe(reworded);
      expect(mergeCatalogText(held, reworded, respelled)).toBe(reworded);
    });

    test('one key in two spellings is never written twice', () => {
      const key = (spelled: string): string => lines(`"${spelled}": "x"`);
      expect(mergeCatalogText('', key('caf\\u00e9'), key('café'))).toBeUndefined();
      expect(mergeCatalogText(key('caf\\u00e9'), key('caf\\u00e9'), key('café'))).toBe(key('café'));
    });
  });

  test('two branches adding the first keys to an absent file merge from an empty base', () => {
    expect(mergeCatalogText('', json({ b: '1' }), json({ a: '2' }))).toBe(json({ a: '2', b: '1' }));
  });
});
