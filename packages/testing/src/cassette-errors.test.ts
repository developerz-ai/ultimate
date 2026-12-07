// Runtime names and env keys land inside code-shaped `fix:` text, so JSON.stringify alone is not
// enough: a raw '<', U+2028 or U+2029 could alter the generated syntax. These pin the escape.

import { describe, expect, test } from 'bun:test';
import {
  CassetteMissingError,
  CassetteRecordRefusedError,
  CassetteSecretError,
} from './cassette-errors';

const LS = String.fromCharCode(0x2028);
const PS = String.fromCharCode(0x2029);
const HOSTILE = `</script><img src=x>${LS}${PS}"\\`;

describe('cassette code-shaped fix keeps runtime values data-only', () => {
  test('a normal name keeps the exact supported fix wording', () => {
    const error = new CassetteMissingError({
      file: '/tmp/cassette.json',
      dir: 'test',
      name: 'vendor_api',
    });
    expect(error.code).toBe('X_CASSETTE_MISSING');
    expect(error.fix).toBe(
      'ULTIMATE_CASSETTE=record bun test test   # with cassette(import.meta.dir, "vendor_api", { record: { hosts: [\'<vendor host>\'] } }), CI unset',
    );
  });

  test('a hostile cassette name cannot alter the generated syntax', () => {
    const error = new CassetteMissingError({
      file: '/tmp/cassette.json',
      dir: 'test',
      name: HOSTILE,
    });
    expect(error.code).toBe('X_CASSETTE_MISSING');
    expect(error.fix).not.toContain('</script>');
    expect(error.fix).not.toContain('<img');
    expect(error.fix).not.toContain(LS);
    expect(error.fix).not.toContain(PS);
    expect(error.fix).toContain('\\u003c/script>');
    expect(error.fix).toContain('\\u2028');
    expect(error.fix).toContain('\\u2029');
    // Authored prose markers stay byte-identical, and the value stays parseable as data.
    expect(error.fix).toContain("'<vendor host>'");
    expect(error.fix.split('\n')).toHaveLength(1);
    const rendered =
      error.fix.split('cassette(import.meta.dir, ')[1]?.split(', { record:')[0] ?? '';
    expect(JSON.parse(rendered)).toBe(HOSTILE);
  });

  test('a secret env key is escaped inside the Bun.env expression', () => {
    const error = new CassetteSecretError({
      file: '/tmp/cassette.json',
      dir: 'test',
      key: `API_${HOSTILE}_KEY`,
      offset: 42,
      encoding: 'utf8',
    });
    expect(error.code).toBe('X_CASSETTE_SECRET');
    expect(error.fix).not.toContain(HOSTILE);
    expect(error.fix).not.toContain(LS);
    expect(error.fix).not.toContain(PS);
    expect(error.fix).toContain(
      'Bun.env["API_\\u003c/script>\\u003cimg src=x>\\u2028\\u2029\\"\\\\_KEY"]',
    );
    expect(error.fix).toContain("'[redacted]'");
    expect(error.fix).toContain('ULTIMATE_CASSETTE=record bun test test');
  });

  test('a normal env key keeps the exact supported fix wording', () => {
    const error = new CassetteSecretError({
      file: '/tmp/cassette.json',
      dir: 'test',
      key: 'API_KEY',
      offset: 7,
      encoding: 'utf8',
    });
    expect(error.fix).toContain('Bun.env["API_KEY"] ?? \'\'');
  });

  test('a record refusal escapes both the cassette name and the host', () => {
    const error = new CassetteRecordRefusedError({
      reason: 'host',
      host: HOSTILE,
      name: HOSTILE,
    });
    expect(error.code).toBe('X_CASSETTE_RECORD_REFUSED');
    expect(error.fix).not.toContain('</script>');
    expect(error.fix).not.toContain('<img');
    expect(error.fix).not.toContain(LS);
    expect(error.fix).not.toContain(PS);
    expect(error.fix).toContain('\\u003c/script>');
    expect(error.fix).toContain('\\u2028');
    expect(error.fix).toContain('\\u2029');
    expect(error.fix).toContain('   # add the host');
    expect(error.fix.split('\n')).toHaveLength(1);
    const name = error.fix.split('cassette(import.meta.dir, ')[1]?.split(', { record:')[0] ?? '';
    const host = error.fix.split('hosts: [')[1]?.split('] }')[0] ?? '';
    expect(JSON.parse(name)).toBe(HOSTILE);
    expect(JSON.parse(host)).toBe(HOSTILE);
  });

  test('a CI refusal keeps its authored command unchanged', () => {
    const error = new CassetteRecordRefusedError({ reason: 'ci', name: 'vendor_api' });
    expect(error.fix).toBe(
      'env -u CI ULTIMATE_CASSETTE=record bun test <test file>   # on a developer machine; CI only replays',
    );
  });
});
