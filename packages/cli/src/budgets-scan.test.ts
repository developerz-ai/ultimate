import { describe, expect, test } from 'bun:test';
import { carriesJson, SCRIPT_TAG, SRC_ATTR } from './budgets-scan';

describe('unit · the budget scanner reads tags in any case', () => {
  test.each([
    '<script src="/a.js"></script>',
    '<SCRIPT SRC="/a.js"></SCRIPT>',
    '<ScRiPt src="/a.js"></sCrIpT\t\n bar>',
  ])('finds %s', (html) => {
    const [match] = [...html.matchAll(SCRIPT_TAG)];
    expect(match).toBeDefined();
    expect(SRC_ATTR.exec(match?.groups?.['attrs'] ?? '')?.groups?.['src']).toBe('/a.js');
  });

  test('an upper-case JSON type is data, not code', () => {
    expect(carriesJson(' TYPE="application/ld+json"')).toBe(true);
  });
});
