// One import, spelled the ways a formatter can spell it, and an insert that lands between imports
// in each. A reader that missed one spelling adds a second import of a name already bound.

import { describe, expect, test } from 'bun:test';
import { bindingImports, importsFrom, readImports, withImportLine } from './source-imports';

const SPELLINGS: Readonly<Record<string, string>> = {
  'single quotes': "import { a, b as c, type D } from '../m';\n",
  'double quotes': 'import { a, b as c, type D } from "../m";\n',
  'no semicolon': "import { a, b as c, type D } from '../m'\n",
  'one name a row': 'import {\n\ta,\n\tb as c,\n\ttype D,\n} from "../m";\n',
  'a comment beside it': "import { a, b as c, type D } from '../m'; // why: '../n'\n",
};

describe('unit · an import reads the same however it is spelled', () => {
  for (const [spelling, source] of Object.entries(SPELLINGS)) {
    test(spelling, () => {
      const [found, ...rest] = readImports(`${source}const after = 1;\n`);
      expect(rest).toEqual([]);
      expect(found?.specifier).toBe('../m');
      expect(found?.typeOnly).toBe(false);
      expect(found?.named?.map((name) => name.text)).toEqual(['a', 'b as c', 'type D']);
      expect(found?.named?.map((name) => name.local)).toEqual(['a', 'c', 'D']);
      // An inserted line is a row of its own, below the statement and whatever shares its row.
      const next = withImportLine(source, "import '../z';", bindingImports(source), () => false);
      expect(next).toBe(`${source}import '../z';\n`);
    });
  }

  test('`type` is a modifier only where a name follows it', () => {
    const list = 'type as T, type, type Row, type Row as R, type as as, type type as Kind';
    const named = readImports(`import { ${list} } from './m';`)[0]?.named ?? [];
    expect(named.map((name) => name.text)).toEqual(list.split(', '));
    expect(named.map((name) => [name.imported, name.local])).toEqual([
      ['type', 'T'],
      ['type', 'type'],
      ['Row', 'Row'],
      ['Row', 'R'],
      ['type', 'as'],
      ['type', 'Kind'],
    ]);
  });

  test('a default, a namespace, a type and a side effect, told apart', () => {
    const source = [
      "import en from './en.json' with { type: 'json' };",
      'import * as api from "./api"',
      "import type { Row } from './row';",
      "import type from './type';",
      "import './x.css';",
      "const lazy = () => import('./lazy');",
      "// import { gone } from './gone';",
    ].join('\n');
    const found = readImports(source);
    expect(found.map((one) => one.specifier)).toEqual([
      './en.json',
      './api',
      './row',
      './type',
      './x.css',
    ]);
    expect(found.map((one) => one.defaultName)).toEqual([
      'en',
      undefined,
      undefined,
      'type',
      undefined,
    ]);
    expect(found[1]?.namespace).toBe('api');
    expect(found.map((one) => one.typeOnly)).toEqual([false, false, true, false, false]);
    expect(source.slice(found[0]?.start, found[0]?.end)).toBe(source.split('\n')[0] ?? '');
    expect(bindingImports(source)).toHaveLength(4);
    expect(importsFrom(source, './gone')).toBe(false);
  });

  test('an unterminated statement ends the read, never the process', () => {
    for (const source of ["import { a } from 'm", 'import {', 'import', "import { a from './b"]) {
      expect(Array.isArray(readImports(source))).toBe(true);
    }
  });
});
