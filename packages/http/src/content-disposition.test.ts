// The one `content-disposition` writer: a quoted ASCII name that nothing can end early, beside
// the exact RFC 8187 name a browser prefers.

import { describe, expect, test } from 'bun:test';
import { contentDisposition } from './content-disposition';

describe('contentDisposition', () => {
  test('an ASCII name is the same in both forms, attachment by default', () => {
    expect(contentDisposition('codes.txt')).toBe(
      `attachment; filename="codes.txt"; filename*=UTF-8''codes.txt`,
    );
  });

  test('a quote, a backslash or a non-ASCII character is _ in the quoted name, exact in filename*', () => {
    expect(contentDisposition('a "b"\\ñ.txt', 'inline')).toBe(
      `inline; filename="a _b___.txt"; filename*=UTF-8''a%20%22b%22%5C%C3%B1.txt`,
    );
  });

  test("RFC 8187 attr-char: ' ( ) * are percent-encoded in filename*", () => {
    expect(contentDisposition("it's (1)*.txt")).toEndWith(
      `filename*=UTF-8''it%27s%20%281%29%2A.txt`,
    );
  });
});
