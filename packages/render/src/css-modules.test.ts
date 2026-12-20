import { afterAll, describe, expect, test } from 'bun:test';
// why: Bun has no mkdtemp and no recursive remove, and `compileStylesheet` reads partials synchronously.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
// why: Bun has no API naming the system temporary directory.
import { tmpdir } from 'node:os';
// why: Bun has no path-joining API.
import { join } from 'node:path';
import {
  compileStylesheet,
  isCssModule,
  isGlobalStylesheet,
  scopeClasses,
  stripCharset,
} from './css-modules';

// A real directory, because a bare `@use` is resolved by Bun against the file that wrote it.
const TOKENS = `${import.meta.dir}/page.module.scss`;

describe('isCssModule', () => {
  test('is decided by the filename, the one spelling', () => {
    expect(isCssModule('a/page.module.scss')).toBe(true);
    expect(isCssModule('a/page.module.css')).toBe(true);
    expect(isCssModule('a/global.scss')).toBe(false);
  });
});

describe('isGlobalStylesheet', () => {
  test('a plain stylesheet is the global layer; a module never is', () => {
    expect(isGlobalStylesheet('apps/web/shared/global.scss')).toBe(true);
    expect(isGlobalStylesheet('apps/web/site/page.module.scss')).toBe(false);
    expect(isGlobalStylesheet('apps/web/site/page.module.css')).toBe(false);
  });
});

describe('scopeClasses', () => {
  test('rewrites every class selector and reports the map', () => {
    const out = scopeClasses('.hero{color:red}.cta:hover{color:blue}', 'abc');
    expect(out.css).toBe('.hero_abc{color:red}.cta_abc:hover{color:blue}');
    expect(out.classes).toEqual({ hero: 'hero_abc', cta: 'cta_abc' });
  });

  test('a decimal is not a class selector', () => {
    expect(scopeClasses('.a{opacity:.5;margin:0.25rem}', 'h').css).toBe(
      '.a_h{opacity:.5;margin:0.25rem}',
    );
  });

  test('a dot inside a string or a url() is left alone', () => {
    const out = scopeClasses(".a{background:url(./b.png);content:'.c'}", 'h');
    expect(out.css).toBe(".a_h{background:url(./b.png);content:'.c'}");
    expect(out.classes).toEqual({ a: 'a_h' });
  });

  test('a bare number run survives the mask, so `flex:1 1 0` is not eaten', () => {
    expect(scopeClasses(".a{flex:1 1 0;content:'x'}", 'h').css).toBe(
      ".a_h{flex:1 1 0;content:'x'}",
    );
  });

  test('a descendant selector scopes both halves', () => {
    expect(scopeClasses('.a .b{color:red}', 'h').css).toBe('.a_h .b_h{color:red}');
  });

  // `:global(...)` is CSS-modules syntax, not CSS. Emitted as written it is an unknown
  // pseudo-class, and a browser drops the WHOLE rule — which is how `Table.module.scss` shipped
  // twelve rules that never styled a cell (no padding, no borders, no header ground).
  test(':global() is unwrapped, so the rule it guards reaches the browser', () => {
    const out = scopeClasses('.table :global(th),.table :global(td){padding:0}', 'h');
    expect(out.css).toBe('.table_h th,.table_h td{padding:0}');
    expect(out.css).not.toContain(':global');
  });

  test('a class inside :global() keeps its name — that is what global means', () => {
    const out = scopeClasses('.wrap :global(.is-open){color:red}', 'h');
    expect(out.css).toBe('.wrap_h .is-open{color:red}');
    expect(out.classes).toEqual({ wrap: 'wrap_h' });
  });

  test(':global() closes on ITS OWN parenthesis, not the first one inside it', () => {
    const out = scopeClasses('.striped :global(tbody tr:nth-child(even) td){color:red}', 'h');
    expect(out.css).toBe('.striped_h tbody tr:nth-child(even) td{color:red}');
  });

  test('a nested :global() is unwrapped all the way down', () => {
    expect(scopeClasses('.a :global(:global(.is-open)){color:red}', 'h').css).toBe(
      '.a_h .is-open{color:red}',
    );
  });

  // The quoted value is masked as a string first, then the `:global()` payload holding that mask
  // is masked again — one restore pass left the inner placeholder in, and the browser read
  // `html[data-theme=\u00000\u0000]`, which printed as `html[data-theme=0]` and matched nothing.
  test.each([["html[data-theme='light']"], ['html[data-theme="light"]']])(
    'a quoted attribute inside :global(%s) survives byte for byte',
    (selector) => {
      const out = scopeClasses(`:global(${selector}) .card{color:red}`, 'h');
      expect(out.css).toBe(`${selector} .card_h{color:red}`);
      expect(out.css).not.toContain('\u0000');
    },
  );

  test('a url() and a string inside one :global() both come back, in order', () => {
    const css = `:global([data-a='x.y'] [data-b="p.q"]) .c{background:url(a.b)}`;
    expect(scopeClasses(css, 'h').css).toBe(
      `[data-a='x.y'] [data-b="p.q"] .c_h{background:url(a.b)}`,
    );
  });

  test('an unclosed :global( is left exactly as written rather than swallowing the sheet', () => {
    const css = '.a :global(th{color:red}.b{color:blue}';
    expect(scopeClasses(css, 'h').css).toBe('.a_h :global(th{color:red}.b_h{color:blue}');
  });
});

describe('compileStylesheet', () => {
  test('compiles nesting and reports scoped classes', () => {
    const out = compileStylesheet(TOKENS, '.hero{color:red;&:hover{color:blue}}');
    expect(out.classes['hero']).toMatch(/^hero_[0-9a-f]{8}$/);
    expect(out.css).toContain(':hover');
  });

  test('the scope is a function of the content, so two checkouts agree', () => {
    const a = compileStylesheet(TOKENS, '.hero{color:red}');
    const b = compileStylesheet('/elsewhere/entirely/page.module.scss', '.hero{color:red}');
    expect(a.classes).toEqual(b.classes);
  });

  // Bun hands a Windows checkout's path over as `D:\…`: split on `/` alone, the whole path was the
  // "basename", so a Windows build minted class names no Linux build of the same app agreed with.
  test('a Windows checkout agrees with a POSIX one — the basename is read across `\\` too', () => {
    const posix = compileStylesheet('/srv/app/site/page.module.scss', '.hero{color:red}');
    const windows = compileStylesheet('D:\\a\\app\\site\\page.module.scss', '.hero{color:red}');
    expect(windows.classes).toEqual(posix.classes);
  });

  test.each([["html[data-theme='light']"], ['html[data-theme="light"]']])(
    'a compiled module keeps the quoted value in :global(%s)',
    (selector) => {
      const out = compileStylesheet(TOKENS, `:global(${selector}) .card{color:red}`);
      expect(out.css).toMatch(/^html\[data-theme=(['"])light\1\] \.card_[0-9a-f]{8}\{color:red\}$/);
    },
  );

  test('a plain stylesheet keeps its class names', () => {
    const out = compileStylesheet('/srv/demo/apps/web/shared/tokens.scss', '.hero{color:red}');
    expect(out.classes).toEqual({});
    expect(out.css).toBe('.hero{color:red}');
  });

  test('a broken stylesheet is X_PRERENDER_FAILED naming the file, never silent', () => {
    expect(() => compileStylesheet(TOKENS, '.hero{gap: $nope}')).toThrow(/did not compile/);
    expect(() => compileStylesheet(TOKENS, '.hero{gap: $nope}')).toThrow(/page\.module\.scss/);
  });

  // Sass's first line names no member for this one ("This mixin is available from multiple global
  // modules."), and the first line is all a build finding keeps — so the name rides along, or the
  // CLI cannot fold every sheet that met it into one `X_SASS_MEMBER_CLASH`.
  test.each([
    ['@include shimmer(1)', 'mixin named shimmer'],
    ['color: tone(red)', 'function named tone'],
    ['gap: $gap', 'variable named gap'],
  ])('a member two `@use … as *` both define is named: %s', (body, named) => {
    const dir = mkdtempSync(join(tmpdir(), 'x-sass-globals-'));
    try {
      const partial =
        '@mixin shimmer { color: red; }\n@function tone($x) { @return $x; }\n$gap: 1px;\n';
      writeFileSync(join(dir, '_fa.scss'), partial);
      writeFileSync(join(dir, '_fb.scss'), partial);
      const source = `@use 'fa' as *;\n@use 'fb' as *;\n.a { ${body}; }\n`;
      expect(() => compileStylesheet(join(dir, 'page.module.scss'), source)).toThrow(
        `This ${named} is available from multiple global modules.`,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // #1786: a clash two `@forward`s make inside a partial is reported by Sass at that partial's
  // line, and the first line a finding keeps named only the page that loaded it — so the CLI could
  // name neither the barrel to edit nor the forward to hide.
  test('a failure inside a partial names the partial and its line after the first line', () => {
    const dir = mkdtempSync(join(tmpdir(), 'x-sass-partial-'));
    try {
      mkdirSync(join(dir, 'styles'));
      writeFileSync(join(dir, 'styles', '_a.scss'), '$zz-clash: 1;\n');
      writeFileSync(join(dir, 'styles', '_b.scss'), '$zz-clash: 2;\n');
      writeFileSync(join(dir, 'styles', '_barrel.scss'), "@forward 'a';\n@forward 'b';\n");
      const page = join(dir, 'page.module.scss');
      const compile = (): unknown => compileStylesheet(page, "@use 'styles/barrel';\n.x{a:1}\n");
      expect(compile).toThrow(
        `${page} did not compile: Error: Two forwarded modules both define a variable named $zz-clash. (in ${realpathSync.native(join(dir, 'styles', '_barrel.scss'))}:2)`,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a failure in the sheet itself carries no location: the sheet is already named', () => {
    expect(() => compileStylesheet(TOKENS, '.hero{gap: $nope}')).toThrow(/: Undefined variable\.$/);
  });

  test('a bare specifier Bun cannot resolve falls back to Sass, so built-ins still load', () => {
    // `@ultimat3/ui/tokens` is the real bare `@use` an app writes, and it resolves through the
    // exports map — but only from a directory that depends on `@ultimat3/ui`, which tier 4 must
    // not. `sass:math` exercises the same importer and its null branch.
    const out = compileStylesheet(TOKENS, "@use 'sass:math';\n.hero{width:math.div(1,2)*100%}");
    expect(out.css).toContain('50%');
  });
});

describe('a compiled sheet carries no encoding claim — it is a fragment, not a file', () => {
  // Dart Sass writes U+FEFF at the head of any compressed output holding a non-ASCII character,
  // and the registry joins modules verbatim: the second module's BOM landed glued to its first
  // selector, and the browser dropped that rule. Seven of seven on one adopter's home stylesheet.
  test("a module with `content: '·'` compiles to CSS whose first byte is the selector's dot", () => {
    const out = compileStylesheet(TOKENS, ".sep{content:'·'}");
    expect(out.css.charCodeAt(0)).toBe('.'.charCodeAt(0));
    expect(out.css).not.toContain('\uFEFF');
    expect(out.css).not.toContain('@charset');
  });

  test('an escaped `\\00b7` is re-emitted literal by Sass, so escaping in the app is no way out', () => {
    const out = compileStylesheet(TOKENS, '.sep{content:"\\00b7"}');
    expect(out.css).toContain('·');
    expect(out.css.charCodeAt(0)).toBe('.'.charCodeAt(0));
  });

  test('a plain stylesheet is held to the same rule — it is joined by the same seam', () => {
    const out = compileStylesheet('/srv/demo/apps/web/shared/global.scss', ".sep{content:'·'}");
    expect(out.css).toStartWith('.sep{');
  });
});

describe('stripCharset', () => {
  test('drops a leading BOM, a leading @charset, and both together', () => {
    expect(stripCharset('\uFEFF.a{color:red}')).toBe('.a{color:red}');
    expect(stripCharset('@charset "UTF-8";.a{color:red}')).toBe('.a{color:red}');
    expect(stripCharset('\uFEFF@charset "UTF-8";\n.a{color:red}')).toBe('.a{color:red}');
  });

  test('leaves a sheet with no claim byte-identical, and a mid-file one alone', () => {
    expect(stripCharset('.a{color:red}')).toBe('.a{color:red}');
    // Not this function's to repair: a `@charset` past byte 0 is invalid CSS wherever it sits.
    expect(stripCharset('.a{}@charset "UTF-8";')).toBe('.a{}@charset "UTF-8";');
  });
});

// Only a SELECTOR names a class. A pass over the whole sheet rewrote every `.ident` it met: a
// font's `local(Inter.Regular)`, a comment's text, and the halves of an escaped-dot class.
describe('scopeClasses reads selector preludes only', () => {
  test('a nested rule after a declaration leaves the declaration value alone', () => {
    const out = scopeClasses('.a{--token:.b;.c{x:y}}', 'h');
    expect(out.css).toBe('.a_h{--token:.b;.c_h{x:y}}');
    expect(out.classes).toEqual({ a: 'a_h', c: 'c_h' });
  });

  test('a dotted name inside a declaration is left alone', () => {
    const css = '@font-face{font-family:Inter;src:local(Inter.Regular)}.a{font:12px Inter.Var}';
    const out = scopeClasses(css, 'h');
    expect(out.css).toBe(
      '@font-face{font-family:Inter;src:local(Inter.Regular)}.a_h{font:12px Inter.Var}',
    );
    expect(out.classes).toEqual({ a: 'a_h' });
  });

  test('a comment gains no phantom class', () => {
    const out = scopeClasses('/*! see .phantom */.a{color:red}', 'h');
    expect(out.css).toBe('/*! see .phantom */.a_h{color:red}');
    expect(out.classes).toEqual({ a: 'a_h' });
  });

  test('an escaped dot is part of ONE class, and the map names it unescaped', () => {
    const out = scopeClasses('.w-1\\.5{width:.375rem}', 'h');
    expect(out.css).toBe('.w-1\\.5_h{width:.375rem}');
    expect(out.classes).toEqual({ 'w-1.5': 'w-1.5_h' });
  });

  test('a rule inside an at-rule is scoped; the at-rule prelude is not', () => {
    const out = scopeClasses(
      '@media (min-width:0.5em){.a{color:red}}@supports (display:grid){.b:is(.c){x:y}}',
      'h',
    );
    expect(out.css).toBe(
      '@media (min-width:0.5em){.a_h{color:red}}@supports (display:grid){.b_h:is(.c_h){x:y}}',
    );
  });
});

describe('the scope suffix', () => {
  const root = mkdtempSync(join(tmpdir(), 'ultimate-css-scope-'));
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  test('two modules with one source and different partials get different class names', () => {
    const files = ['one', 'two'].map((dir, index) => {
      mkdirSync(join(root, dir));
      writeFileSync(join(root, dir, '_tone.scss'), `$tone: ${index === 0 ? 'red' : 'blue'};`);
      return join(root, dir, 'page.module.scss');
    });
    const source = "@use 'tone';.card{color:tone.$tone}";
    const [one, two] = files.map((file) => compileStylesheet(file, source));
    expect(one?.css).toContain('color:red');
    expect(two?.css).toContain('color:blue');
    expect(one?.classes['card']).not.toBe(two?.classes['card']);
  });
});

describe('scopeClasses: hostile input', () => {
  test('masks strings, url() and comments exactly as before', () => {
    const css = '.a::after{content:".b \\" .c"} .d{background:url(.e.png)} /* .f */ .g{}';
    const { css: out, classes } = scopeClasses(css, 'h');
    expect(Object.keys(classes).sort()).toEqual(['a', 'd', 'g']);
    expect(out).toContain('content:".b \\" .c"');
    expect(out).toContain('url(.e.png)');
    expect(out).toContain('/* .f */');
  });

  test('openers that never close cost linear time', () => {
    for (const opener of ['/*', '"', "'", 'url(']) {
      const css = `.a{} ${opener}.x `.repeat(20_000);
      const started = performance.now();
      scopeClasses(css, 'h');
      expect(performance.now() - started).toBeLessThan(500);
    }
  });
});
