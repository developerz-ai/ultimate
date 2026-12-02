// The selectors in these expressions come from the scraped page. They are data inside generated
// JavaScript, so a live separator or a closing tag must never survive into the source text.
import { describe, expect, test } from 'bun:test';
import { clearExpression, focusExpression, snapshotExpression } from './cdp-snapshot';

// Built from pieces: a literal '${1}' inside a template trips the scanner even in a test.
const HOSTILE =
  'a[title=' +
  String.fromCharCode(92) +
  '"' +
  '</script>' +
  '\u2028' +
  String.fromCharCode(92) +
  '$' +
  '{1}' +
  '\u2029' +
  String.fromCharCode(92) +
  '`]';

type Expression = (selector: string, options?: { readonly reveal?: boolean }) => string;

const expressions: readonly (readonly [string, Expression])[] = [
  ['snapshotExpression', snapshotExpression],
  ['clearExpression', clearExpression],
  ['focusExpression', focusExpression],
];

const evaluate = (source: string, document: unknown): unknown =>
  new Function('document', 'getComputedStyle', 'Event', `return ${source};`)(
    document,
    () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    class StubEvent {
      constructor(
        public readonly type: string,
        public readonly init: unknown,
      ) {}
    },
  );

describe('unit · a page selector is text in the generated expression, never source', () => {
  for (const [name, expression] of expressions) {
    test(`${name}: hostile characters are escaped, and the selector reaches the query byte-for-byte`, () => {
      const source = expression(HOSTILE);
      expect(source).not.toMatch(/[\u2028\u2029]/);
      expect(source).not.toContain('</script');
      expect(source).toContain('\\u003c');
      expect(source).toContain('\\u2028');
      expect(source).toContain('\\u2029');

      const asked: unknown[] = [];
      const element = {
        value: 'before',
        attributes: [],
        textContent: '',
        tagName: 'DIV',
        dispatchEvent(): void {},
        getAttribute(): string | null {
          return null;
        },
        getBoundingClientRect(): Record<string, number> {
          return { left: 0, top: 0, width: 0, height: 0 };
        },
        focus(): void {},
        contains(): boolean {
          return false;
        },
      };
      const document = {
        querySelector(selector: unknown): unknown {
          asked.push(selector);
          return element;
        },
        querySelectorAll(selector: unknown): unknown {
          asked.push(selector);
          return [element];
        },
        elementFromPoint(): null {
          return null;
        },
      };
      expect(() => evaluate(source, document)).not.toThrow();
      expect(asked).toEqual([HOSTILE]);
    });
  }

  test('a plain selector produces the same expression as a string literal with no escapes', () => {
    for (const expression of expressions.map(([, expression]) => expression)) {
      expect(expression('#go')).toContain('"#go"');
      expect(expression('#go')).not.toContain('\\u003c');
    }
  });
});
