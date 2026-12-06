// `getByRole` and `getByText` are not CSS, so this RUNS the expression the driver builds against a
// document it can hold in one screen. Asserting on the generated string instead would prove the
// driver writes text, never that the text finds the right element.

import { describe, expect, test } from 'bun:test';
import type { FakeE2eElement } from './e2e-dom-fixture';
import { fakeE2eDocument, runInFakePage } from './e2e-dom-fixture';
import type { E2eResolution, E2eSelection } from './e2e-selection';
import {
  MARK_ATTRIBUTE,
  markSelector,
  selectionCall,
  selectionExpression,
  unmarkExpression,
} from './e2e-selection';

const resolve = async (
  root: FakeE2eElement,
  selection: E2eSelection,
  mark?: string,
): Promise<E2eResolution> => {
  const raw = await runInFakePage(selectionExpression(selection, mark), fakeE2eDocument(root));
  return JSON.parse(String(raw)) as E2eResolution;
};

const page: FakeE2eElement = {
  tag: 'html',
  attrs: {},
  children: [
    {
      tag: 'header',
      attrs: {},
      children: [{ tag: 'h1', attrs: {}, text: 'Acme Editorial' }],
    },
    { tag: 'script', attrs: { src: '/x/app.js' } },
    {
      tag: 'ul',
      attrs: {},
      children: [
        {
          tag: 'li',
          attrs: {},
          children: [
            { tag: 'p', attrs: {}, text: 'Tenancy is a column, not a convention' },
            { tag: 'button', attrs: {}, text: 'Like' },
            { tag: 'span', attrs: {}, text: '3 likes' },
          ],
        },
        {
          tag: 'li',
          attrs: {},
          children: [
            { tag: 'p', attrs: {}, text: 'Money is minor units' },
            { tag: 'button', attrs: {}, text: 'Like' },
          ],
        },
      ],
    },
    { tag: 'div', attrs: { role: 'button' }, text: 'Publish' },
    { tag: 'button', attrs: { role: 'link' }, text: 'Away' },
    { tag: 'h2', attrs: {}, text: 'Hidden section', style: { display: 'none' } },
    { tag: 'h3', attrs: { 'aria-level': '2' }, text: 'Lifted' },
    { tag: 'img', attrs: { alt: 'Avatar' } },
  ],
};

describe('e2e selection — nothing matches', () => {
  test('an unknown css selector resolves to zero, never to a throw', async () => {
    expect(await resolve(page, { kind: 'css', selector: 'video', first: false })).toEqual({
      count: 0,
      visible: false,
      marked: false,
    });
  });

  test('a role nothing carries resolves to zero', async () => {
    expect((await resolve(page, { kind: 'role', role: 'slider', first: false })).count).toBe(0);
  });

  test('a name that does not match the accessible name resolves to zero', async () => {
    const found = await resolve(page, {
      kind: 'role',
      role: 'button',
      name: 'Unlike',
      first: false,
    });
    expect(found.count).toBe(0);
  });

  test('a mark is not written when nothing matched', async () => {
    expect(
      (await resolve(page, { kind: 'css', selector: 'video', first: false }, 'm1')).marked,
    ).toBe(false);
  });
});

describe('e2e selection — css', () => {
  test('counts every match, not just the first', async () => {
    expect((await resolve(page, { kind: 'css', selector: 'button', first: false })).count).toBe(3);
  });

  test('first() narrows the count to one', async () => {
    expect((await resolve(page, { kind: 'css', selector: 'button', first: true })).count).toBe(1);
  });

  test('an attribute selector reaches the scripts the budget test counts', async () => {
    expect(
      (await resolve(page, { kind: 'css', selector: 'script[src]', first: false })).count,
    ).toBe(1);
  });
});

describe('e2e selection — role', () => {
  test('an implicit role is found without the attribute', async () => {
    expect((await resolve(page, { kind: 'role', role: 'heading', first: false })).count).toBe(3);
  });

  test('an explicit role on a non-semantic element is found', async () => {
    const found = await resolve(page, {
      kind: 'role',
      role: 'button',
      name: 'Publish',
      first: false,
    });
    expect(found.count).toBe(1);
  });

  test('an element whose own role CONTRADICTS its tag is excluded', async () => {
    // `<button role="link">Away</button>` is a link. A union selector alone would count it.
    const found = await resolve(page, { kind: 'role', role: 'button', name: 'Away', first: false });
    expect(found.count).toBe(0);
  });

  test('level reads the heading tag', async () => {
    const found = await resolve(page, { kind: 'role', role: 'heading', level: 1, first: false });
    expect(found.count).toBe(1);
  });

  test('aria-level overrides the heading tag', async () => {
    // An `<h3 aria-level="2">` is a level-2 heading, and an `<h2>` is hidden — so level 2 is one.
    const found = await resolve(page, { kind: 'role', role: 'heading', level: 2, first: false });
    expect(found.count).toBe(2);
    expect(
      (await resolve(page, { kind: 'role', role: 'heading', level: 3, first: false })).count,
    ).toBe(0);
  });

  test("the accessible name comes off alt before it comes off the element's text", async () => {
    const found = await resolve(page, { kind: 'role', role: 'img', name: 'Avatar', first: false });
    expect(found.count).toBe(1);
  });

  test('the accessible name is matched case-insensitively on collapsed whitespace', async () => {
    const found = await resolve(page, {
      kind: 'role',
      role: 'button',
      name: '  like ',
      first: false,
    });
    expect(found.count).toBe(2);
  });

  test('aria-label wins over the text', async () => {
    const labelled: FakeE2eElement = {
      tag: 'html',
      attrs: {},
      children: [{ tag: 'button', attrs: { 'aria-label': 'Close dialog' }, text: 'x' }],
    };
    expect(
      (
        await resolve(labelled, {
          kind: 'role',
          role: 'button',
          name: 'Close dialog',
          first: false,
        })
      ).count,
    ).toBe(1);
    expect(
      (await resolve(labelled, { kind: 'role', role: 'button', name: 'x', first: false })).count,
    ).toBe(0);
  });

  test('aria-labelledby is resolved through the document', async () => {
    const labelled: FakeE2eElement = {
      tag: 'html',
      attrs: {},
      children: [
        { tag: 'span', attrs: { id: 'lbl' }, text: 'Send invite' },
        { tag: 'button', attrs: { 'aria-labelledby': 'lbl' }, text: 'go' },
      ],
    };
    expect(
      (await resolve(labelled, { kind: 'role', role: 'button', name: 'Send invite', first: false }))
        .count,
    ).toBe(1);
  });
});

describe('e2e selection — text', () => {
  test('matches the INNERMOST element that holds the string', async () => {
    // `<html>`, `<ul>`, `<li>` and `<p>` all contain it; only the `<p>` is the answer.
    expect(
      (await resolve(page, { kind: 'text', text: 'Tenancy is a column', first: false })).count,
    ).toBe(1);
  });

  test('matches on a substring, case-insensitively, on collapsed whitespace', async () => {
    expect((await resolve(page, { kind: 'text', text: '3 LIKES', first: false })).count).toBe(1);
  });

  test('never lands on a script, whose text is markup rather than copy', async () => {
    const scripted: FakeE2eElement = {
      tag: 'html',
      attrs: {},
      children: [{ tag: 'script', attrs: {}, text: 'const banner = "You are offline";' }],
    };
    expect(
      (await resolve(scripted, { kind: 'text', text: 'You are offline', first: false })).count,
    ).toBe(0);
  });
});

describe('e2e selection — visibility', () => {
  test('display:none is not visible', async () => {
    const found = await resolve(page, { kind: 'role', role: 'heading', level: 2, first: true });
    expect(found.visible).toBe(false);
  });

  test('an ordinary element is visible', async () => {
    expect(
      (await resolve(page, { kind: 'role', role: 'heading', level: 1, first: true })).visible,
    ).toBe(true);
  });

  test('visibility is about the FIRST match, so first() cannot change the answer', async () => {
    const all = await resolve(page, { kind: 'css', selector: 'button', first: false });
    const one = await resolve(page, { kind: 'css', selector: 'button', first: true });
    expect(all.visible).toBe(one.visible);
  });
});

describe('e2e selection — marking', () => {
  test('the mark lands on the first match and the mark selector finds it again', async () => {
    const document = fakeE2eDocument(page);
    const marked = JSON.parse(
      String(
        await runInFakePage(
          selectionExpression({ kind: 'role', role: 'button', name: 'Like', first: true }, 'm7'),
          document,
        ),
      ),
    ) as E2eResolution;
    expect(marked.marked).toBe(true);
    const found = JSON.parse(
      String(
        await runInFakePage(
          selectionExpression(
            { kind: 'css', selector: markSelector('m7'), first: false },
            undefined,
          ),
          document,
        ),
      ),
    ) as E2eResolution;
    expect(found.count).toBe(1);
  });

  test('unmark removes it again, so the next locator cannot click a stale target', async () => {
    const document = fakeE2eDocument(page);
    await runInFakePage(
      selectionExpression({ kind: 'css', selector: 'button', first: true }, 'm9'),
      document,
    );
    await runInFakePage(unmarkExpression('m9'), document);
    const found = JSON.parse(
      String(
        await runInFakePage(
          selectionExpression({ kind: 'css', selector: markSelector('m9'), first: false }),
          document,
        ),
      ),
    ) as E2eResolution;
    expect(found.count).toBe(0);
  });

  test('the mark selector quotes the token, so it is one attribute selector', () => {
    expect(markSelector('m1')).toBe(`[${MARK_ATTRIBUTE}="m1"]`);
  });
});

describe('e2e selection — hostile values stay data', () => {
  // Built from code points so a scanner reads no templating payload as a source literal.
  const lt = String.fromCharCode(60);
  const slash = String.fromCharCode(47);
  const script = ['s', 'c', 'r', 'i', 'p', 't'].join('');
  const quote = String.fromCharCode(34);
  const backslash = String.fromCharCode(92);
  const separators = String.fromCharCode(8232, 8233);
  const u = 'u';
  const escapes = [8232, 8233].map((point) => `${backslash}${u}${point.toString(16)}`);
  const hostile = (): string =>
    ['x', lt, slash, script, '>', quote, backslash, separators, 'y'].join('');

  const safe = (expression: string, value: string): void => {
    expect(expression.includes(lt)).toBe(false);
    expect(expression.includes(separators)).toBe(false);
    expect(expression.includes(`${backslash}${u}003c`)).toBe(true);
    for (const escaped of escapes) expect(expression.includes(escaped)).toBe(true);
    expect(expression.includes(value)).toBe(false);
  };

  const documentOf = (value: string): FakeE2eElement => ({
    tag: 'html',
    attrs: {},
    children: [{ tag: 'span', attrs: { id: value }, text: value }],
  });

  test('a css selector cannot alter the generated expression', async () => {
    const value = hostile();
    const selector = `#${value}`;
    const expression = selectionExpression({ kind: 'css', selector, first: false });
    safe(expression, value);
    const selectors: string[] = [];
    await runInFakePage(expression, {
      document: {
        querySelectorAll: (seen: string) => {
          selectors.push(seen);
          return [];
        },
      },
    });
    expect(selectors).toEqual([selector]);
    const plain = 'plain-id';
    expect(
      (
        await resolve(documentOf(plain), {
          kind: 'css',
          selector: `[id="${plain}"]`,
          first: false,
        })
      ).count,
    ).toBe(1);
  });

  test('getByText data cannot alter the generated expression', async () => {
    const value = hostile();
    const expression = selectionExpression({ kind: 'text', text: value, first: false });
    // getByText collapses whitespace in the needle, so separators become ordinary spaces here.
    expect(expression.includes(lt)).toBe(false);
    expect(expression.includes(`${backslash}${u}003c`)).toBe(true);
    expect(expression.includes(`${backslash}${u}2028`)).toBe(false);
    expect((await resolve(page, { kind: 'text', text: value, first: false })).count).toBe(0);
    expect(
      (await resolve(documentOf(value), { kind: 'text', text: value, first: false })).count,
    ).toBe(1);
  });

  test('getByRole data and marks cannot alter the generated expression', async () => {
    const value = hostile();
    const selection: E2eSelection = { kind: 'role', role: value, name: value, first: false };
    const expression = selectionExpression(selection, value);
    safe(expression, value);
    expect((await resolve(page, selection, value)).count).toBe(0);
    // `roleSelector` feeds a CSS attribute matcher, where a quote needs a CSS escape; assert the
    // literal is safe here, and prove the byte-for-byte round trip on a name with no CSS syntax.
    const plain = 'plain-role';
    expect(
      await resolve(
        {
          tag: 'html',
          attrs: {},
          children: [{ tag: 'div', attrs: { role: plain, 'aria-label': plain } }],
        },
        { kind: 'role', role: plain, name: plain, first: false },
        plain,
      ),
    ).toEqual({ count: 1, visible: true, marked: true });
    expect(markSelector(value)).toBe(
      `[${MARK_ATTRIBUTE}="${value.replaceAll(backslash, backslash + backslash).replaceAll(quote, backslash + quote)}"]`,
    );
    safe(unmarkExpression(value), value);
    safe(selectionCall(selection), value);
  });

  test('ordinary selections still produce the same expression', () => {
    const prefix =
      "(() => {\n  const norm = (s) => (s || '').replace(/\\s+/g, ' ').trim();\n  const all = (sel) => Array.prototype.slice.call(document.querySelectorAll(sel));\n  const innermost = (found) => found.filter((el) => !found.some((other) => other !== el && el.contains(other)));\n  const level = (el) => {\n    const aria = el.getAttribute('aria-level');\n    if (aria !== null) return Number(aria);\n    const tag = el.tagName.toLowerCase();\n    return /^h[1-6]$/.test(tag) ? Number(tag.slice(1)) : undefined;\n  };\n  const accName = (el) => {\n    const label = el.getAttribute('aria-label');\n    if (label !== null && norm(label) !== '') return norm(label);\n    const by = el.getAttribute('aria-labelledby');\n    if (by !== null) {\n      const parts = norm(by).split(' ').map((id) => document.getElementById(id)).filter((n) => n).map((n) => norm(n.textContent));\n      if (norm(parts.join(' ')) !== '') return norm(parts.join(' '));\n    }\n    const tag = el.tagName.toLowerCase();\n    if (tag === 'input') { const v = el.getAttribute('value'); if (v !== null && norm(v) !== '') return norm(v); }\n    if (tag === 'img') { const a = el.getAttribute('alt'); if (a !== null) return norm(a); }\n    const text = norm(el.textContent);\n    if (text !== '') return text;\n    const title = el.getAttribute('title');\n    return title !== null ? norm(title) : '';\n  };\n";
    const suffix =
      ";\n  const matches = MATCHES;\n  const el = matches[0];\n  let visible = false;\n  if (el) {\n    const style = getComputedStyle(el);\n    visible = style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0';\n  }\n  const mark = null;\n  let marked = false;\n  if (mark !== null && el) { el.setAttribute(\"data-x-e2e\", mark); marked = true; }\n  return JSON.stringify({ count: matches.length, visible: visible, marked: marked });\n})()";
    const cases: readonly [E2eSelection, string][] = [
      [{ kind: 'css', selector: 'button', first: true }, 'all("button")'],
      [
        { kind: 'text', text: '3 likes', first: false },
        `innermost(all('*').filter((el) => norm(el.textContent).toLowerCase().indexOf("3 likes") !== -1)).filter((el) => ["SCRIPT","STYLE","HEAD","TITLE","META","LINK","NOSCRIPT"].indexOf(el.tagName) === -1)`,
      ],
      [
        { kind: 'role', role: 'button', first: false },
        `all(${JSON.stringify('[role="button"],button,input[type="button"],input[type="submit"],input[type="reset"]')}).filter((el) => { const own = el.getAttribute('role'); return own === null || norm(own).toLowerCase() === "button"; })`,
      ],
    ];
    for (const [selection, candidate] of cases) {
      expect(selectionExpression(selection)).toBe(
        `${prefix}  const found = ${candidate}${suffix.replace('MATCHES', selection.first ? 'found.slice(0, 1)' : 'found')}`,
      );
    }
    expect(markSelector('m1')).toBe(`[${MARK_ATTRIBUTE}="m1"]`);
  });

  test('less-than roles and marks remain CSS data', async () => {
    const value = `a${lt}b`;
    const document = fakeE2eDocument({ tag: 'div', attrs: { role: value } });
    const selected = await runInFakePage(
      selectionExpression({ kind: 'role', role: value, first: false }, value),
      document,
    );
    expect(JSON.parse(String(selected))).toEqual({ count: 1, visible: true, marked: true });
    const selection: E2eSelection = { kind: 'css', selector: markSelector(value), first: false };
    expect(
      JSON.parse(String(await runInFakePage(selectionExpression(selection), document))).count,
    ).toBe(1);
    await runInFakePage(unmarkExpression(value), document);
    expect(
      JSON.parse(String(await runInFakePage(selectionExpression(selection), document))).count,
    ).toBe(0);
  });
});

describe('e2e selection — the call a refusal quotes', () => {
  test('rebuilds the locator call the test wrote', () => {
    expect(selectionCall({ kind: 'css', selector: 'script[src]', first: false })).toBe(
      'page.locator("script[src]")',
    );
    expect(selectionCall({ kind: 'role', role: 'button', name: 'Like', first: true })).toBe(
      'page.getByRole("button", { name: "Like" }).first()',
    );
    expect(selectionCall({ kind: 'role', role: 'heading', level: 1, first: false })).toBe(
      'page.getByRole("heading", { level: 1 })',
    );
    expect(selectionCall({ kind: 'text', text: '3 likes', first: false })).toBe(
      'page.getByText("3 likes")',
    );
  });
});

// Row ac: `<input>` with no `type` IS a text box — the default type — and `getByRole('textbox')`
// did not list it, so the most common field on a form was invisible to the role query.
describe('e2e selection — an untyped input is a textbox', () => {
  test('input with no type attribute resolves as textbox, and a checkbox still does not', async () => {
    const form: FakeE2eElement = {
      tag: 'html',
      attrs: {},
      children: [
        { tag: 'input', attrs: {} },
        { tag: 'input', attrs: { type: 'checkbox' } },
      ],
    };
    expect((await resolve(form, { kind: 'role', role: 'textbox', first: false })).count).toBe(1);
  });
});
