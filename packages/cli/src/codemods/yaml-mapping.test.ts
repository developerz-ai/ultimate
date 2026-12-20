// The one YAML read the config codemods share: a top-level mapping, or `undefined` for anything a
// codemod must not rewrite — text that does not parse, a list, a scalar, an empty document.

import { describe, expect, test } from 'bun:test';
import { yamlMapping } from './yaml-mapping';

describe('unit · yamlMapping', () => {
  test('a mapping is returned as read', () => {
    expect(yamlMapping('migrate:\n  enabled: true\n  backoffLimit: 1\n')).toEqual({
      migrate: { enabled: true, backoffLimit: 1 },
    });
  });

  test('text that does not parse is undefined, never a throw', () => {
    expect(yamlMapping('extra: [unclosed\n')).toBe(undefined);
  });

  test('a list, a scalar and an empty document are no mapping', () => {
    expect(yamlMapping('- a\n- b\n')).toBe(undefined);
    expect(yamlMapping('just text\n')).toBe(undefined);
    expect(yamlMapping('')).toBe(undefined);
  });
});
