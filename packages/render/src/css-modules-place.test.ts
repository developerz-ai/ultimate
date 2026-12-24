// Where a stylesheet that does not compile stopped, as data beside the cause: `x` prints the line and
// a caret from it. The cause itself is unchanged — `x build` reads member clashes out of its text.

import { afterAll, beforeAll, expect, test } from 'bun:test';
// why: Bun has no mkdtemp and no recursive remove, and `compileStylesheet` reads partials synchronously.
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
// why: Bun has no API naming the system temporary directory.
import { tmpdir } from 'node:os';
// why: Bun has no path-joining API.
import { join } from 'node:path';
import { compileStylesheet } from './css-modules';
import { PrerenderFailedError } from './errors';

let dir = '';
beforeAll(() => {
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'x-sass-place-')));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function placeOf(sheet: string, source: string): unknown {
  try {
    compileStylesheet(sheet, source);
  } catch (error) {
    return error instanceof PrerenderFailedError ? error.meta?.['place'] : error;
  }
  return expect.unreachable('the stylesheet compiled');
}

test('a fault in the sheet: its line and column, 1-based, and the text of that line', () => {
  const page = join(dir, 'page.module.scss');
  expect(placeOf(page, '.a {\n  color: $nope;\n}\n')).toEqual({
    file: page,
    line: 2,
    column: 10,
    text: '  color: $nope;',
  });
});

test('a fault in a partial is placed in the partial', () => {
  const partial = join(dir, '_tokens.scss');
  writeFileSync(partial, '$a: 1px;\n$b: $missing;\n');
  expect(placeOf(join(dir, 'b.module.scss'), "@use 'tokens';\n.a{b:c}\n")).toEqual({
    file: partial,
    line: 2,
    column: 5,
    text: '$b: $missing;',
  });
});
