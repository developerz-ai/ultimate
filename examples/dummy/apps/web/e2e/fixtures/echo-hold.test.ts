/**
 * `literalOf` encodes test values as data: quoted once, with every character that could end a
 * string, break a line or close a script tag escaped before the text reaches generated code.
 */

import { describe, expect, test } from 'bun:test';
import { ECHO_HOLDS, literalOf } from './echo-hold';

/** Evaluate an encoded literal the way the browser does, to prove it carried only its own value. */
const read = (literal: string): string => new Function(`return ${literal};`)() as string;

describe('literalOf', () => {
  test('an ordinary key stays exactly JSON.stringify’s quoted literal', () => {
    expect(literalOf(ECHO_HOLDS)).toBe(JSON.stringify(ECHO_HOLDS));
    expect(literalOf(ECHO_HOLDS)).toBe('\"e2eEchoHolds\"');
  });

  test('quotes, backslashes, angle brackets and separators become data', () => {
    const raw = 'a\"b\\c</script>\u2028\u2029';
    const literal = literalOf(raw);

    // One line, one quoted literal: no raw separator, quote breakout or closing tag survives.
    expect(literal).toBe('\"a\\"b\\\\c\\u003c/script>\\u2028\\u2029\"');
    expect(literal).not.toContain('\u2028');
    expect(literal).not.toContain('\u2029');
    expect(literal).not.toContain('<');
  });

  test('the encoded literal evaluates back to the original value', () => {
    const raw = 'a\"b\\c</script>\u2028\u2029';
    expect(read(literalOf(raw))).toBe(raw);
    expect(read(literalOf(ECHO_HOLDS))).toBe(ECHO_HOLDS);
  });
});
