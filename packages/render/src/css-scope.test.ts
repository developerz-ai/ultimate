// The class scanner against CSS a browser accepts: what it renames, what it must leave alone, and
// that no input makes it look back. `css-modules.test.ts` holds the compile around it.

import { describe, expect, test } from 'bun:test';
import { compileStylesheet } from './css-modules';
import { scopeClasses } from './css-scope';

interface Case {
  readonly name: string;
  readonly css: string;
  readonly out: string;
  /** Every class the map names, in order. */
  readonly classes: readonly string[];
}

/** CPU time of this thread: what other processes take on a busy machine is not the scanner's cost. */
const cpuMs = (): number => {
  const { user, system } = process.threadCpuUsage();
  return (user + system) / 1_000;
};

const check = ({ css, out, classes }: Case): void => {
  const scoped = scopeClasses(css, 'h');
  expect(scoped.css).toBe(out);
  expect(Object.keys(scoped.classes)).toEqual([...classes]);
};

describe('strings, url() and comments are one token each', () => {
  test.each<Case>([
    {
      name: 'a quoted url() closes on its quote, not on a ) inside it',
      css: `.a{background:url("data:image/svg+xml,<g transform='rotate(90)' class='.x'/>")}.b{c:d}.e::after{content:"x"}.f{c:d}`,
      out: `.a_h{background:url("data:image/svg+xml,<g transform='rotate(90)' class='.x'/>")}.b_h{c:d}.e_h::after{content:"x"}.f_h{c:d}`,
      classes: ['a', 'b', 'e', 'f'],
    },
    {
      name: 'white space before the quote, and the other quote',
      css: `.a{b:url( '.x) "{')}.c{d:e}`,
      out: `.a_h{b:url( '.x) "{')}.c_h{d:e}`,
      classes: ['a', 'c'],
    },
    {
      name: 'an unquoted url() with an escaped ), braces, a semicolon and a quote',
      css: String.raw`.a{b:url(x\).y;{.z}'/*)}.c{d:e}`,
      out: String.raw`.a_h{b:url(x\).y;{.z}'/*)}.c_h{d:e}`,
      classes: ['a', 'c'],
    },
    {
      name: 'URL( is url(',
      css: '.a{b:URL(data:x;{.y})}.c{d:e}',
      out: '.a_h{b:URL(data:x;{.y})}.c_h{d:e}',
      classes: ['a', 'c'],
    },
    {
      name: 'a function whose name ends in url is a function: its string is a string',
      css: `.a{b:my-url(1 ")" .5)}.c{d:e}`,
      out: `.a_h{b:my-url(1 ")" .5)}.c_h{d:e}`,
      classes: ['a', 'c'],
    },
    {
      name: 'an escaped quote in a class name opens no string',
      css: String.raw`.a\"b{c:d}.e::after{content:".x"}.f{c:d}`,
      out: String.raw`.a\"b_h{c:d}.e_h::after{content:".x"}.f_h{c:d}`,
      classes: ['a"b', 'e', 'f'],
    },
    {
      name: 'a string continued over an escaped newline',
      css: '.a{b:"x\\\n.y{"}.c{d:e}',
      out: '.a_h{b:"x\\\n.y{"}.c_h{d:e}',
      classes: ['a', 'c'],
    },
    {
      name: 'a comment anywhere in a selector, holding a brace and a quote',
      css: `.a/*{.x'*/.b,/*;*/.c{d:e}.f{g:h}`,
      out: `.a_h/*{.x'*/.b_h,/*;*/.c_h{d:e}.f_h{g:h}`,
      classes: ['a', 'b', 'c', 'f'],
    },
  ])('$name', check);
});

describe('an escape is part of the name it is in', () => {
  test.each<Case>([
    {
      name: 'braces, a semicolon and a parenthesis in a class name',
      css: String.raw`.a\{b{c:d}.e\;f .g\}{c:d}.i\(j{c:d}.k{c:d}`,
      out: String.raw`.a\{b_h{c:d}.e\;f_h .g\}_h{c:d}.i\(j_h{c:d}.k_h{c:d}`,
      classes: ['a{b', 'e;f', 'g}', 'i(j', 'k'],
    },
    {
      name: 'a dot escaped inside an id or a tag names no class',
      css: String.raw`#a\.b .c,x\.y{d:e}`,
      out: String.raw`#a\.b .c_h,x\.y{d:e}`,
      classes: ['c'],
    },
    {
      name: 'a hex escape and the white space that ends it',
      css: String.raw`.\31 0 .b\.5{c:d}`,
      out: String.raw`.\31 0_h .b\.5_h{c:d}`,
      classes: ['10', 'b.5'],
    },
  ])('$name', check);
});

describe('at-rules', () => {
  test.each<Case>([
    {
      name: '@scope names classes in its prelude, both ends of it',
      css: '@scope (.card) to (.content > .x){.t{a:b}:scope{a:b}}',
      out: '@scope (.card_h) to (.content_h > .x_h){.t_h{a:b}:scope{a:b}}',
      classes: ['card', 'content', 'x', 't'],
    },
    {
      name: '@scope in any case, behind a comment, nested in a rule',
      css: '.a{b:c;/*! .x */@SCOPE (.d){.e{f:g}}}',
      out: '.a_h{b:c;/*! .x */@SCOPE (.d_h){.e_h{f:g}}}',
      classes: ['a', 'd', 'e'],
    },
    {
      name: 'a cascade layer is no class, with a comment before it too',
      css: '@layer a.b,c.d;/*! k */@layer a.b{.c{d:e}}',
      out: '@layer a.b,c.d;/*! k */@layer a.b{.c_h{d:e}}',
      classes: ['c'],
    },
    {
      name: '@container, @supports selector(), @property and @font-feature-values',
      css: '@container style(--x: .b){.a{b:c}}@supports selector(.x:has(.y)){.d{e:f}}@property --p{syntax:"<length>";inherits:false}@font-feature-values Font.One{@styleset{nice:12}}',
      out: '@container style(--x: .b){.a_h{b:c}}@supports selector(.x:has(.y)){.d_h{e:f}}@property --p{syntax:"<length>";inherits:false}@font-feature-values Font.One{@styleset{nice:12}}',
      classes: ['a', 'd'],
    },
    {
      name: 'keyframe offsets and @page',
      css: '@keyframes f{0.5%{a:b}.5%{a:b}}@page :first{margin:.5in}.a{b:c}',
      out: '@keyframes f{0.5%{a:b}.5%{a:b}}@page :first{margin:.5in}.a_h{b:c}',
      classes: ['a'],
    },
    {
      name: 'an at-rule whose name only starts with scope',
      css: '@scoped (.a){.b{c:d}}',
      out: '@scoped (.a){.b_h{c:d}}',
      classes: ['b'],
    },
  ])('$name', check);
});

describe('selectors', () => {
  test.each<Case>([
    {
      name: 'nested rules, with and without &, after declarations',
      css: '.a{b:c;&.d{e:f}.g &{e:f}> .i{e:f}@media (min-width:.5em){.j{e:f}}}',
      out: '.a_h{b:c;&.d_h{e:f}.g_h &{e:f}> .i_h{e:f}@media (min-width:.5em){.j_h{e:f}}}',
      classes: ['a', 'd', 'g', 'i', 'j'],
    },
    {
      name: 'classes inside :not, :is, :has, :host and ::slotted',
      css: ':not(.a):is(.b,.c):has(> .d) :host(.e) ::slotted(.f){g:h}',
      out: ':not(.a_h):is(.b_h,.c_h):has(> .d_h) :host(.e_h) ::slotted(.f_h){g:h}',
      classes: ['a', 'b', 'c', 'd', 'e', 'f'],
    },
    {
      name: 'a view-transition class is the value of a declaration, never renamed',
      css: '::view-transition-group(.card),.a::view-transition-old(*.card.x){b:c}.a{view-transition-class:card}',
      out: '::view-transition-group(.card),.a_h::view-transition-old(*.card.x){b:c}.a_h{view-transition-class:card}',
      classes: ['a'],
    },
    {
      name: 'a custom property holding a block is a value, and the rule after it is a rule',
      css: '.a{--m:.b{c:d;};--n:{.e{f:g}};h:i;.j{k:l}}.m{n:o}',
      out: '.a_h{--m:.b{c:d;};--n:{.e{f:g}};h:i;.j_h{k:l}}.m_h{n:o}',
      classes: ['a', 'j', 'm'],
    },
    {
      name: 'names outside ASCII',
      css: '.é-1 .🎉b{c:d}',
      out: '.é-1_h .🎉b_h{c:d}',
      classes: ['é-1', '🎉b'],
    },
  ])('$name', check);
});

describe(':global()', () => {
  test.each<Case>([
    {
      name: 'a list is each of its selectors under what surrounds it, never a loose global rule',
      css: '.t :global(th, td):hover{a:b}.u :global(*, *::before){a:b}',
      out: '.t_h th:hover,.t_h td:hover{a:b}.u_h *,.u_h *::before{a:b}',
      classes: ['t', 'u'],
    },
    {
      name: 'a list that joins a compound keeps joining it',
      css: '.t:global(.x, .y).z{a:b}',
      out: '.t_h.x.z_h,.t_h.y.z_h{a:b}',
      classes: ['t', 'z'],
    },
    {
      name: 'a list on its own is that list',
      css: ':global(.x, .y),.z{a:b}',
      out: '.x,.y,.z_h{a:b}',
      classes: ['z'],
    },
    {
      name: 'a list inside :not() stays one argument',
      css: '.a:not(:global(.x, .y)):not(.b:global(.x, .y)){c:d}',
      out: '.a_h:not(.x,.y):not(.b_h:is(.x,.y)){c:d}',
      classes: ['a', 'b'],
    },
    {
      name: 'a comma inside its own function or string is not a list',
      css: `.a :global(:is(th,td):first-child [data-x="p,q"]){b:c}`,
      out: `.a_h :is(th,td):first-child [data-x="p,q"]{b:c}`,
      classes: ['a'],
    },
    {
      name: 'a nested wrapper that holds the list',
      css: '.a :global(:global(.x, .y)){b:c}',
      out: '.a_h .x,.a_h .y{b:c}',
      classes: ['a'],
    },
    {
      name: 'a global keyframes name, and an escaped ) in a payload',
      css: String.raw`@keyframes :global(fade){from{a:b}}.c :global(.x\)y) .d{a:b}`,
      out: String.raw`@keyframes fade{from{a:b}}.c_h .x\)y .d_h{a:b}`,
      classes: ['c', 'd'],
    },
    {
      name: 'an unclosed wrapper costs its own rule only',
      css: '.a :global(.x{b:c}.d :global(.y){b:c}',
      out: '.a_h :global(.x_h{b:c}.d_h .y{b:c}',
      classes: ['a', 'x', 'd'],
    },
  ])('$name', check);
});

describe('through Sass, as a sheet ships', () => {
  const names = (source: string): string[] =>
    Object.keys(compileStylesheet('/srv/app/site/page.module.scss', source).classes);

  test('a chevron in a data: URL leaves the rest of the sheet scoped', () => {
    const chevron = `url("data:image/svg+xml,%3Cpath transform='rotate(90)' d='M6 9l6 6'/%3E")`;
    const source = `.select{background:${chevron} no-repeat}.hint{a:b}.quote::before{content:"x"}.tail{a:b}`;
    expect(names(source)).toEqual(['select', 'hint', 'quote', 'tail']);
  });

  test('@scope, a kept comment before @layer, and a :global() list', () => {
    expect(names('@scope (.card) to (.body){.title{a:b}}')).toEqual(['card', 'body', 'title']);
    expect(names('/*! kept */@layer app.theme{.title{a:b}}')).toEqual(['title']);
    const { css } = compileStylesheet('/srv/page.module.scss', '.t{:global(th, td){padding:0}}');
    expect(css).toMatch(/^(\.t_[0-9a-f]{8}) th,\1 td\{padding:0\}$/);
  });
});

describe('every scan moves forward only', () => {
  // Each opener left open, nested and repeated: what never closes ends with the sheet (a string,
  // with its line), and nothing is read twice for it.
  const openers = [
    '/*',
    '"',
    "'",
    'url(',
    'url("',
    'URL( ',
    '\\',
    '(',
    ')',
    '{',
    '}',
    ':global(',
    '.a :global(.b{',
    '::view-transition-old(',
    '--x:{',
    '--x:{}',
    '@scope (.a',
    '.a\\',
    '.a:global(.b,.c){}',
    '/**/',
  ];

  test('an opener repeated 20,000 times costs linear time', () => {
    for (const opener of openers) {
      for (const unit of [opener, `${opener}.x `, `.a{} ${opener}\n`]) {
        const css = unit.repeat(20_000);
        const started = cpuMs();
        scopeClasses(css, 'h');
        expect(cpuMs() - started, JSON.stringify(unit)).toBeLessThan(1_000);
      }
    }
  }, 30_000);

  test('nothing but a class name ever changes, whatever the input', () => {
    // A seeded walk over the fragments the scanner treats specially: with every scoped name put
    // back, and `:global()` left out, the sheet is the one that went in.
    const parts = [...openers.filter((one) => !one.includes('global')), ' ', ';', ',', '.b', 'c:d'];
    let seed = 7;
    const next = (): number => {
      seed = (seed * 48_271) % 2_147_483_647;
      return seed;
    };
    for (let round = 0; round < 4_000; round += 1) {
      const css = Array.from({ length: 12 }, () => parts[next() % parts.length] ?? '').join('');
      expect(scopeClasses(css, 'SFX').css.replaceAll('_SFX', '')).toBe(css);
    }
  });
});
