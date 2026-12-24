// A JSX prop that is no HTML attribute: what a server page writes for one, held to what Solid's own
// server writes for the same element, so the one set of JSX types an app is checked against means
// one thing in an island and on a page. Where the two differ on purpose, the test says why.

import { describe, expect, test } from 'bun:test';
import { ssrElement } from '@solidjs/web';
import { Hole } from './hole';
import { h } from './jsx';
import { renderToHtml } from './render-html';
import { renderAlone } from './render-walk';

type Props = Record<string, unknown>;

const ours = (tag: string, props: Props): string => String(renderAlone(h(tag, props), 0, {}));

const solids = (tag: string, props: Props): string => {
  const node: unknown = ssrElement(tag, props, undefined, false);
  return String((node as { readonly t: unknown }).t);
};

/** Two spellings of one element: attribute order, `x=""` against `x`, and `/>` say nothing. */
const same = (html: string): string =>
  html
    .replace(
      /^<(\w+)((?:\s+[^\s=>/]+(?:="[^"]*")?)*)\s*\/?>/,
      (_all, tag: string, attrs: string) => {
        const pairs = attrs.match(/[^\s=]+(?:="[^"]*")?/g) ?? [];
        const sorted = pairs.map((one) => one.replace(/=""$/, '')).sort();
        return `<${tag} ${sorted.join(' ')}>`;
      },
    )
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'");

const TABLE: readonly (readonly [tag: string, props: Props, html: string])[] = [
  ['textarea', { name: 'bio', value: 'typed' }, '<textarea name="bio">typed</textarea>'],
  ['textarea', { defaultValue: 'stored' }, '<textarea>stored</textarea>'],
  ['textarea', { value: '' }, '<textarea></textarea>'],
  ['textarea', { value: 0 }, '<textarea>0</textarea>'],
  ['textarea', { value: undefined, children: 'child' }, '<textarea>child</textarea>'],
  ['textarea', { value: 'a </textarea><b> & c' }, ''],
  ['input', { value: 'typed' }, '<input value="typed">'],
  ['input', { name: 'title', defaultValue: 'stored' }, '<input name="title" value="stored">'],
  ['input', { defaultValue: '"><b>' }, ''],
  ['input', { type: 'checkbox', defaultChecked: true }, '<input type="checkbox" checked>'],
  ['input', { type: 'checkbox', defaultChecked: false }, '<input type="checkbox">'],
  ['input', { type: 'checkbox', checked: true, value: 'on' }, ''],
  ['option', { value: 'a', defaultSelected: true }, '<option value="a" selected></option>'],
  ['video', { defaultMuted: true, controls: true }, '<video muted controls></video>'],
  ['audio', { defaultMuted: true }, '<audio muted></audio>'],
  ['select', { name: 'plan', value: 'b' }, '<select name="plan"></select>'],
  ['p', { class: ['card', false, 'open'] }, '<p class="card open"></p>'],
  ['p', { class: { card: true, open: false, wide: 1 } }, '<p class="card wide"></p>'],
  [
    'p',
    { class: ['a', ['b', { c: true, d: null }], undefined, null, 'a'] },
    '<p class="a b c"></p>',
  ],
  ['p', { class: 'one two' }, '<p class="one two"></p>'],
  ['p', { class: ['"><b>'] }, ''],
  ['p', { textContent: 'hello' }, '<p>hello</p>'],
  ['p', { textContent: '<b>&' }, '<p>&lt;b>&amp;</p>'],
  ['p', { textContent: 7 }, '<p>7</p>'],
  ['p', { innerText: 'hello' }, '<p>hello</p>'],
  ['p', { textContent: 'text', children: 'child' }, '<p>text</p>'],
  // A name that is state on one element is an ordinary attribute on every other.
  ['li', { value: 3 }, '<li value="3"></li>'],
  ['button', { value: 'x' }, '<button value="x"></button>'],
];

describe('a prop that is no attribute reads as Solid’s server writes it', () => {
  test.each(TABLE.map(([tag, props, html]) => [tag, JSON.stringify(props), props, html] as const))(
    '<%s %s>',
    (tag, _shown, props, html) => {
      const written = ours(tag, props);
      expect(same(written)).toBe(same(solids(tag, props)));
      if (html !== '') expect(same(written)).toBe(same(html));
    },
  );
});

describe('a page never hydrates, so what goes out is what a person sees', () => {
  test('a value given wins over a default, as on the property an island sets', () => {
    expect(ours('input', { value: 'typed', defaultValue: 'stored' })).toBe('<input value="typed">');
    expect(ours('textarea', { defaultValue: 'stored', value: 'typed' })).toBe(
      '<textarea>typed</textarea>',
    );
    expect(ours('input', { type: 'checkbox', checked: false, defaultChecked: true })).toBe(
      '<input type="checkbox">',
    );
  });

  test('a value that is absent leaves the default standing', () => {
    expect(ours('input', { value: undefined, defaultValue: 'stored' })).toBe(
      '<input value="stored">',
    );
    expect(ours('input', { value: null, defaultValue: 'stored' })).toBe('<input value="stored">');
    expect(ours('input', { value: 'typed', defaultValue: undefined })).toBe(
      '<input value="typed">',
    );
  });

  test('a value that opens with a line break keeps it: the parser drops the first', () => {
    expect(ours('textarea', { value: '\nfirst' })).toBe('<textarea>\n\nfirst</textarea>');
    expect(ours('textarea', { value: '\r\nfirst' })).toBe('<textarea>\n\r\nfirst</textarea>');
    expect(ours('textarea', { value: 'a\nb' })).toBe('<textarea>a\nb</textarea>');
  });

  test('children written with their own guard line are left as they are', () => {
    expect(ours('textarea', { children: '\nfirst' })).toBe('<textarea>\nfirst</textarea>');
  });
});

describe('<select value> marks the option it names', () => {
  const Option = (props: Props) => h('option', { value: props['of'] }, String(props['of']));
  const select = (props: Props, ...children: unknown[]) =>
    renderToHtml(h('select', props, ...children));

  test('directly, in a group, from a component, a thunk, a list, a promise and a hole', async () => {
    const options = ['a', 'b'].map((of) => h(Option, { of }));
    const marked = '<option value="a">a</option><option value="b" selected>b</option>';
    expect(await select({ value: 'b' }, options)).toBe(`<select>${marked}</select>`);
    expect(await select({ value: 'b' }, () => options)).toBe(`<select>${marked}</select>`);
    expect(await select({ value: 'b' }, Promise.resolve(options))).toBe(
      `<select>${marked}</select>`,
    );
    expect(await select({ value: 'b' }, h(Hole, { fallback: null }, options))).toBe(
      `<select>${marked}</select>`,
    );
    expect(await select({ value: 'b' }, h('optgroup', { label: 'g' }, options))).toBe(
      `<select><optgroup label="g">${marked}</optgroup></select>`,
    );
  });

  test('a number names its text, and an option with no value is named by its label', async () => {
    expect(await select({ value: 2 }, h('option', { value: '2' }, 'two'))).toContain('selected');
    expect(await select({ value: 'a & b' }, h('option', null, ' a &\n b '))).toContain('selected');
  });

  test('a label is read once, and markup in one still renders', async () => {
    let reads = 0;
    const label = () => {
      reads += 1;
      return 'b';
    };
    expect(await select({ value: 'b' }, h('option', null, label))).toBe(
      '<select><option selected>b</option></select>',
    );
    expect(reads).toBe(1);
    expect(await select({ value: 'b' }, h('option', { value: 'b', innerHTML: '<i>b</i>' }))).toBe(
      '<select><option value="b" selected><i>b</i></option></select>',
    );
    expect(await select({ value: 'b' }, h('option', null, Promise.resolve('b')))).toBe(
      '<select><option>b</option></select>',
    );
  });

  test('a list names several; one value marks only the first of two alike', async () => {
    const three = ['a', 'b', 'a'].map((of) => h(Option, { of }));
    expect(
      (await select({ multiple: true, value: ['a'] }, three)).match(/ selected/g),
    ).toHaveLength(2);
    expect((await select({ value: 'a' }, three)).match(/ selected/g)).toHaveLength(1);
  });

  test('an option that says it is selected beside a list of others: the list still names its own', async () => {
    const html = await select(
      { multiple: true, value: ['a', 'b'] },
      h('option', { value: 'a', selected: true }, 'a'),
      ['b', 'c'].map((of) => h(Option, { of })),
    );
    expect(html).toContain('<option value="b" selected>');
    expect(html).toContain('<option value="c">');
  });

  test('an option that says it is selected decides for itself', async () => {
    const html = await select(
      { value: 'b' },
      h('option', { value: 'a', selected: true }, 'a'),
      h('option', { value: 'b' }, 'b'),
    );
    expect(html).toBe(
      '<select><option value="a" selected>a</option><option value="b">b</option></select>',
    );
  });

  test('no value, or one no option has, marks none; the next select starts afresh', async () => {
    const options = ['a', 'b'].map((of) => h(Option, { of }));
    expect(await select({}, options)).not.toContain('selected');
    expect(await select({ value: null }, options)).not.toContain('selected');
    expect(await select({ value: 'z' }, options)).not.toContain('selected');
    const two = await renderToHtml([
      h('select', { value: 'a' }, options),
      h('select', null, options),
    ]);
    expect(two.match(/ selected/g)).toHaveLength(1);
  });
});

describe('what the content is never escaped twice, or not at all', () => {
  test('a script’s textContent is code, as its children are', () => {
    expect(ours('script', { textContent: 'if (a && b) x("</script>")' })).toBe(
      '<script>if (a && b) x("<\\/script>")</script>',
    );
  });

  test('innerHTML stays the one way to write markup', () => {
    expect(ours('p', { innerHTML: '<b>x</b>', textContent: 'y' })).toBe('<p><b>x</b></p>');
  });
});
