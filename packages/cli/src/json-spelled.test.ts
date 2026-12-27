// A file read and printed is the same bytes, whatever its author escaped.

import { describe, expect, test } from 'bun:test';
import { parseSpelled, printSpelled, readSpelled } from './json-spelled';

describe('unit · json spelled', () => {
  test('what is read is printed byte for byte: escapes, raw characters, quotes, other values', () => {
    const text = String.raw`{
  "caf\u00e9": "10\u00a0€",
  "nested": {
    "quote": "say \"hi\" \\ \/ \n",
    "$&": "$1 {count, plural, one {#} other {#}}",
    "wave": "\ud83d\udc4b 👋"
  },
  "rest": [
    1,
    true,
    null,
    ""
  ]
}
`;
    expect(printSpelled(parseSpelled(text))).toBe(text);
  });

  test('a long string full of escapes is printed as it was read', () => {
    const long = String.raw`\"\u00a0\\é`.repeat(50_000);
    const text = `{\n  "long": "${long}",\n  "next": "\\\\"\n}\n`;
    expect(printSpelled(parseSpelled(text)) === text).toBe(true);
  });

  test('a spelled string says what JSON.parse says', () => {
    const spelled = parseSpelled(String.raw`{ "a": "10\u00a0\"€\"" }`)?.['a'];
    expect(spelled).toBe(String.raw`10\u00a0\"€\"`);
    expect(readSpelled(String(spelled))).toBe('10\u00a0"€"');
  });

  test('text that is no JSON object is refused, an escape JSON does not know included', () => {
    for (const text of ['', '[]', '"a"', 'null', '<<<<<<< HEAD', String.raw`{ "a": "\q" }`]) {
      expect(parseSpelled(text)).toBeUndefined();
    }
  });
});
