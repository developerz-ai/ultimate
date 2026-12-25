// What `exportRows` writes, `importRows` reads back as it was. The writer spelled `''` and `null` both as
// nothing and the reader takes nothing for `null`, so every empty string came home as null; and a lone
// null in a one-column csv is a blank line, which the reader skips.

import { describe, expect, test } from 'bun:test';
import {
  type EncodePageInput,
  type ExportRecord,
  type ExportValue,
  encodeExportPage,
  hasBlankLine,
} from './export-format';
import { readCsvHeader, readImportRecord, splitRecords } from './import-format';

type Format = EncodePageInput['format'];

const written = (format: Format, columns: readonly string[], records: readonly ExportRecord[]) =>
  encodeExportPage({ subject: 'rt', format, columns, records, header: true });

/** The file through the importer's own reader: header, records, cells. Text, as csv has no types. */
function read(format: Format, columns: readonly string[], bytes: Uint8Array): readonly unknown[] {
  const { records } = splitRecords({
    subject: 'rt',
    format,
    bytes,
    offset: 0,
    line: 1,
    final: true,
    maxRecords: 1_000_000,
    maxRecordBytes: 1_000_000,
  });
  const [first, ...rest] = records;
  if (format === 'ndjson' || first === undefined) {
    return records.map((one) => readImportRecord(format, columns, one.text));
  }
  const order = readCsvHeader('rt', columns, first);
  return rest.map((one) => readImportRecord(format, order, one.text));
}

const bytesOf = (text: string): Uint8Array => new TextEncoder().encode(text);
const textOf = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

/** Deterministic, so a red run is the same red run. */
function draws(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return state / 2_147_483_648;
  };
}

describe('a csv written by the exporter and read by the importer', () => {
  test('an empty string and a null are two spellings, and come back as two values', () => {
    const records = [
      { id: '1', note: '' },
      { id: '2', note: null },
      { id: '3', note: 'x' },
    ];
    const file = written('csv', ['id', 'note'], records);
    expect(textOf(file)).toBe('id,note\n1,""\n2,\n3,x\n');
    expect(read('csv', ['id', 'note'], file)).toEqual(records.map((record) => ({ record })));
  });

  test('a one-column file keeps its empty strings, first and last row included', () => {
    const records = ['', 'x', ''].map((note) => ({ note }));
    const file = written('csv', ['note'], records);
    expect(read('csv', ['note'], file)).toEqual(records.map((record) => ({ record })));
  });

  // No text here leads with a character a spreadsheet evaluates: those gain an apostrophe on purpose.
  test('2,000 random files of either format read back as written', () => {
    const TEXT = ['', 'a', ' ', '"', '""', ',', '\n', 'x\r\n', 'é', 'a,b', 'null', '0', ' x '];
    const next = draws(7);
    for (let n = 0; n < 2_000; n += 1) {
      const columns = ['a', 'b', 'c'].slice(0, 1 + Math.floor(next() * 3));
      const cell = (): ExportValue => {
        const pick = TEXT[Math.floor(next() * (TEXT.length + 1))];
        // A lone null in one column is the one row csv cannot spell; the next block is about it.
        return pick ?? (columns.length === 1 ? '' : null);
      };
      const records = Array.from({ length: Math.floor(next() * 5) }, () =>
        Object.fromEntries(columns.map((column) => [column, cell()])),
      );
      const format = next() < 0.5 ? 'csv' : 'ndjson';
      expect(read(format, columns, written(format, columns, records))).toEqual(
        records.map((record) => ({ record })),
      );
    }
  });

  test('a file an older version wrote still reads as it did: nothing is null', () => {
    expect(read('csv', ['id', 'note'], bytesOf('id,note\n1,\n2,x\n'))).toEqual([
      { record: { id: '1', note: null } },
      { record: { id: '2', note: 'x' } },
    ]);
    // And its blank lines are still no rows.
    expect(read('csv', ['note'], bytesOf('note\nx\n\ny\n'))).toHaveLength(2);
  });
});

describe('the one row a csv cannot spell', () => {
  const page = (format: Format, columns: readonly string[], records: readonly ExportRecord[]) =>
    hasBlankLine({ subject: 'rt', format, columns, records, header: true });

  test('is a null in a one-column csv: written as before, read back as no row', () => {
    expect(textOf(written('csv', ['note'], [{ note: null }, { note: 'x' }]))).toBe('note\n\nx\n');
    expect(page('csv', ['note'], [{ note: 'x' }, { note: null }])).toBe(true);
  });

  test('and nothing else', () => {
    expect(page('csv', ['note'], [{ note: '' }])).toBe(false);
    expect(page('csv', ['a', 'b'], [{ a: null, b: null }])).toBe(false);
    expect(page('ndjson', ['note'], [{ note: null }])).toBe(false);
  });
});
