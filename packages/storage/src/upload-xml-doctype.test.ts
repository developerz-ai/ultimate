// XML whose document type gives a browser entities the text does not declare is refused as a page.
// Beside upload.test.ts, which is at its line ceiling.

import { describe, expect, test } from 'bun:test';
import { isStorageError } from './errors';
import { sniffContentType, uploadPolicy, validateUpload } from './upload';

const bytesOf = (text: string): Uint8Array => new TextEncoder().encode(text);

describe('xml under a document type the browser knows', () => {
  const XML = uploadPolicy({ allowedContentTypes: ['application/xml', 'text/xml'] });
  const upload = (body: string): string => {
    try {
      validateUpload(
        { key: 'a/data.xml', declaredContentType: 'application/xml', bytes: bytesOf(body) },
        XML,
      );
    } catch (error) {
      return isStorageError(error) ? error.code : `not-a-storage-error: ${String(error)}`;
    }
    return 'no-error-thrown';
  };

  // What the browser reads is not what the text shows: a document type naming a DTD the browser ships
  // defines entities with no `<!ENTITY>` in sight. Chrome ran the script in each.
  const XHTML_DTD = '<!DOCTYPE d PUBLIC "-//W3C//DTD XHTML 1.0 Strict//EN" "x">';
  test.each([
    [
      'the SVG namespace',
      `${XHTML_DTD}<d><script xmlns="http&colon;//www.w3.org/2000/svg">alert(1)</script></d>`,
    ],
    [
      'the XHTML namespace',
      `${XHTML_DTD}<d><script xmlns="http&colon;//www.w3.org/1999/xhtml">alert(1)</script></d>`,
    ],
  ])('an entity of a DTD the browser ships cannot hide %s', (_label, body) => {
    expect(sniffContentType(bytesOf(body))).toBe('text/html');
    expect(upload(body)).toBe('X_STORAGE_TYPE_REJECTED');
  });

  test('a document type with only its own five entities is still data', () => {
    const body =
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist><string>a &amp; b &#38; c</string></plist>';
    expect(sniffContentType(bytesOf(body))).toBe('text/plain');
    expect(upload(body)).toBe('no-error-thrown');
  });
});
