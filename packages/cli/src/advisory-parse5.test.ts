// What the parse5 override and its acknowledged advisory rest on (GHSA-wp8c-jm64-5g84: two low
// surrogates in a row crash the parser): nothing loads the `parse5` package, and the copy the Solid
// compiler bundles never reads an author's text. Red here means SECURITY.md's account is out of date.

import { describe, expect, test } from 'bun:test';
import { transformIslandTsx } from './solid-loader';

const LOW = '\uDC00\uDC00';
const ESCAPED = '\\uDC00\\uDC00';
const ENTITY = '&#xDC00;&#xDC00;';

const compile = (name: string, jsx: string): Promise<string> =>
  transformIslandTsx(`export const A = () => ${jsx};`, `advisory-parse5-${name}.tsx`);

describe('unit · parse5 is declared by the Solid compiler and loaded by nothing', () => {
  test('its bundle requires no parse5, so an override of the package moves no code', async () => {
    const source = await Bun.file(Bun.resolveSync('@solidjs/babel-plugin', import.meta.dir)).text();
    // Statements only: the bundled copy's own doc comments show `require('parse5')`.
    const required = [...source.matchAll(/^(?!\s*\*).*\brequire\(['"]([^'"]+)['"]\)/gm)].map(
      (match) => match[1],
    );
    expect(required).toContain('@babel/plugin-syntax-jsx');
    expect(required).not.toContain('parse5');
  });

  // The control: the bundled parser does run on every template, so the cases below are not vacuous.
  test('the bundled parser still reads every template', async () => {
    await expect(compile('malformed', '<p><div>a</div></p>')).rejects.toThrow('malformed');
  });

  test.each([
    ['text', `<div><b>a</b>${LOW}</div>`],
    ['entity', `<div><b>a</b>${ENTITY}</div>`],
    ['literal', `<div><b>a</b>{"${ESCAPED}"}</div>`],
    ['between-brackets', `<div><b>a</b>{"> ${ESCAPED} <"}</div>`],
    ['attribute', `<div title={"a>${ESCAPED}<"}><b /></div>`],
    ['textarea', `<div><textarea>${ENTITY}</textarea></div>`],
    ['script', `<div><script>{"${ESCAPED}"}</script></div>`],
    ['title', `<title>${ENTITY}</title>`],
  ])('two low surrogates in a template never reach it: %s', async (name, jsx) => {
    expect(await compile(name, jsx)).toContain('template');
  });
});
