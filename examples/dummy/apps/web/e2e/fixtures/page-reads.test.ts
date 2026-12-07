/**
 * The page-read expressions are SOURCE: a post id is data inside them, never syntax. These cases
 * feed ids that would close a `<script>`, break a line or end a string, and run the generated source
 * against a stubbed document to prove the selector arrives unchanged.
 */

import { describe, expect, test } from 'bun:test';
import type { E2eTab } from '@ultimat3/testing';
import { everyCount, like, likeCount, likeCounts } from './page-reads';

/**
 * A hostile id, built from codes so the test file itself carries no raw line separator or closing
 * tag for an editor, scanner or minifier to reinterpret. Every character chosen has a job: `<` and
 * `/` can close a script, the quotes and backslash can end a JS string, and the separators split a
 * line wherever `//` was an option.
 */
const HOSTILE_ID = [
  'post',
  String.fromCharCode(60), // '<'
  '/script',
  String.fromCharCode(62), // '>'
  'quotes"',
  "'",
  'backslash\\',
  'line',
  String.fromCharCode(0x2028),
  String.fromCharCode(0x2029),
].join('');

// Expected CSS string, independent of the production encoder.
const CSS_ID = HOSTILE_ID.replaceAll('\\', '\\\\').replaceAll('"', '\\"');

/** The only thing the generated source may call: record each selector and answer a fake element. */
const stubDocument = (selectors: string[], element: unknown): void => {
  Reflect.set(globalThis, 'document', {
    querySelector: (selector: string): unknown => {
      selectors.push(selector);
      return element;
    },
    querySelectorAll: (selector: string): readonly unknown[] => {
      selectors.push(selector);
      return [element];
    },
  });
};

/** Run generated source as the page would, and hand back what the stub saw. */
const runInPage = (source: string, element: unknown): readonly string[] => {
  const selectors: string[] = [];
  stubDocument(selectors, element);
  try {
    // The generated source is what is under test; its escaped literals decode to the hostile id.
    const evaluate = new Function(`'use strict'; return (${source});`) as () => unknown;
    evaluate();
    return selectors;
  } finally {
    Reflect.deleteProperty(globalThis, 'document');
  }
};

/** An escaped source has no raw breakout character; every one appears as a JS unicode escape. */
const expectEscaped = (source: string): void => {
  expect(source).not.toContain('<');
  expect(source).not.toContain(String.fromCharCode(0x2028));
  expect(source).not.toContain(String.fromCharCode(0x2029));
  expect(source).toContain('\\u003c');
  expect(source).toContain('\\u2028');
  expect(source).toContain('\\u2029');
};

/** Catch the expression `like()` hands to the tab, so the private clickLike is exercised as used. */
const clickExpressionFor = async (postId: string): Promise<string> => {
  let expression = '';
  const tab = {
    waitFor: async () => undefined,
    evaluate: async (source: string): Promise<unknown> => {
      expression = source;
      return source.startsWith('Boolean(');
    },
  } as unknown as E2eTab;
  await expect(like(tab, postId)).resolves.toBeUndefined();
  expect(expression.startsWith('Boolean(')).toBe(true);
  return expression.slice('Boolean('.length, -')'.length);
};

describe('page-read expressions treat a post id as data', () => {
  test('likeCounts', () => {
    const source = likeCounts(HOSTILE_ID);
    expectEscaped(source);
    expect(runInPage(source, { dataset: { likeCount: '7' } })).toEqual([
      `[data-like-count][data-post="${CSS_ID}"]`,
    ]);
  });

  test('likeCount', () => {
    const source = likeCount(HOSTILE_ID);
    expectEscaped(source);
    expect(runInPage(source, { dataset: { likeCount: '7' } })).toEqual([
      `[data-like-count][data-post="${CSS_ID}"]`,
    ]);
  });

  test('everyCount', () => {
    const source = everyCount(HOSTILE_ID, 3);
    expectEscaped(source);
    expect(runInPage(source, { dataset: { likeCount: '3' } })).toEqual([
      `[data-like-count][data-post="${CSS_ID}"]`,
    ]);
  });

  test('clickLike selects and clicks the hostile id', async () => {
    const expression = await clickExpressionFor(HOSTILE_ID);
    expectEscaped(expression);
    let clicked = 0;
    const selectors = runInPage(expression, { click: () => (clicked += 1) });
    expect(selectors).toEqual([`[data-like-button="${CSS_ID}"]`]);
    expect(clicked).toBe(1);
  });

  test('a normal id is byte-identical and still resolves', () => {
    const id = '01010101-0101-4101-8101-010101010101';
    const selector = `[data-like-count][data-post="${id}"]`;
    expect(likeCounts(id)).toBe(
      `[...document.querySelectorAll(${JSON.stringify(selector)})].map((el) => Number(el.dataset.likeCount))`,
    );
    expect(runInPage(likeCounts(id), { dataset: { likeCount: '2' } })).toEqual([selector]);
  });
});
