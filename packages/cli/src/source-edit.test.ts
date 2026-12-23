// The text edits a registrar makes, over the ways an app's formatter leaves the object it edits: a
// last entry with no comma, tabs, four spaces, one line. Each result is parsed, so an edit that
// leaves a missing comma is red here rather than in the app.

import { describe, expect, test } from 'bun:test';
import { withKeyedLine, withLastRows, withSortedImport } from './source-edit';

const parses = (source: string): boolean => {
  new Bun.Transpiler({ loader: 'ts' }).transformSync(source);
  return true;
};

describe('unit · rows added to an object land in its own layout', () => {
  test.each([
    [
      'two spaces',
      'const x = f({\n  a: 1,\n});\n',
      'const x = f({\n  a: 1,\n  b: {\n    c: 2,\n  },\n});\n',
    ],
    [
      'no trailing comma',
      'const x = f({\n  a: 1\n})\n',
      'const x = f({\n  a: 1,\n  b: {\n    c: 2,\n  },\n})\n',
    ],
    [
      'tabs',
      'const x = f({\n\ta: 1,\n});\n',
      'const x = f({\n\ta: 1,\n\tb: {\n\t\tc: 2,\n\t},\n});\n',
    ],
    [
      'four spaces',
      'const x = f({\n    a: 1,\n});\n',
      'const x = f({\n    a: 1,\n    b: {\n        c: 2,\n    },\n});\n',
    ],
    [
      'a comment beside the last',
      'const x = f({\n  a: 1 // one\n});\n',
      'const x = f({\n  a: 1, // one\n  b: {\n    c: 2,\n  },\n});\n',
    ],
    [
      'on one line',
      'const x = f({ a: 1 });\n',
      'const x = f({ a: 1, \n  b: {\n    c: 2,\n  },\n});\n',
    ],
    ['empty', 'const x = f({});\n', 'const x = f({\n  b: {\n    c: 2,\n  },\n});\n'],
  ])('%s', (_name, source, expected) => {
    const next = withLastRows(source, source.indexOf('{'), '  b: {\n    c: 2,\n  },');
    expect(next).toBe(expected);
    expect(parses(next ?? '')).toBe(true);
  });

  test('an object that never closes is nobody’s to edit', () => {
    expect(withLastRows('f({ a: 1', 2, '  b: 2,')).toBeUndefined();
  });

  test('a keyed line sorts in, and the entry it follows gains the comma it lacked', () => {
    const last = withKeyedLine('\n\talpha: a,\n\tbeta: b\n', 'gamma', '  gamma: g,', '  ');
    expect(last).toBe('\n\talpha: a,\n\tbeta: b,\n\tgamma: g,\n');
    const middle = withKeyedLine('\n    alpha: a,\n    gamma\n', 'beta', '  beta: b,', '  ');
    expect(middle).toBe('\n    alpha: a,\n    beta: b,\n    gamma\n');
  });
});

describe('unit · an import is added once, whatever the quotes', () => {
  const line = "import { b } from '@app/b';";
  test('one already there in double quotes is there', () => {
    const source = 'import { b } from "@app/b"\nimport { c } from "@app/c"\n';
    expect(withSortedImport(source, line, '@app/b')).toBe(source);
  });

  test('a new one sorts between double-quoted neighbours, above the relative group', () => {
    const source =
      'import { a } from "@app/a"\nimport { c } from "@app/c"\nimport { z } from "./z"\n';
    expect(withSortedImport(source, line, '@app/b').split('\n')[1]).toBe(line);
    const last = 'import { a } from "@app/a";\nimport { z } from "./z";\n';
    expect(withSortedImport(last, line, '@app/b').split('\n')[1]).toBe(line);
  });
});
