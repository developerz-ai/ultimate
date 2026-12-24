// JSON as the app's Biome prints it: an array on one line while it fits, objects one key a line.

import { describe, expect, test } from 'bun:test';
import { printJson } from './json-layout';

describe('unit · printJson', () => {
  test('a short array stays on one line; one past the width is one entry per line', () => {
    const steps = ['typecheck', 'lint', 'unit'];
    expect(printJson({ steps, skip: {} }, 80)).toBe(
      '{\n  "steps": ["typecheck", "lint", "unit"],\n  "skip": {}\n}\n',
    );
    expect(printJson({ steps }, 20)).toBe(
      '{\n  "steps": [\n    "typecheck",\n    "lint",\n    "unit"\n  ]\n}\n',
    );
  });

  test('the comma after an array counts towards its line', () => {
    const line = '  "a": ["b", "c"]';
    expect(printJson({ a: ['b', 'c'] }, line.length)).toContain(line);
    expect(printJson({ a: ['b', 'c'], d: 1 }, line.length)).not.toContain(line);
    expect(printJson({ a: ['b', 'c'], d: 1 }, line.length + 1)).toContain(`${line},`);
  });

  test('an array of objects is one a line, and every value is the one it was given', () => {
    const value = { a: [{ b: [1, null] }, 'x"\n'], c: [], d: [[true]], e: { f: { g: -1.5 } } };
    const text = printJson(value, 100);
    expect(JSON.parse(text)).toEqual(value);
    expect(text).toContain('  "a": [\n    {\n      "b": [1, null]\n    },\n    "x\\"\\n"\n  ],\n');
    expect(text).toContain('  "c": [],\n');
  });
});
