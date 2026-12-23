// An xhtml-namespaced body is not accepted as application/xml, and the upload ceiling is screened
// where it is declared — an explicit null refused, never defaulted. Split from upload.test.ts.

import { describe, expect, test } from 'bun:test';
import { isStorageError } from './errors';
import { sniffContentType, uploadPolicy, validateUpload } from './upload';

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    return isStorageError(error) ? error.code : `not-a-storage-error: ${String(error)}`;
  }
  return 'no-error-thrown';
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** Signature + a plausible IHDR chunk header: enough for a sniffer, not a decoder. */
function genuinePng(padding = 64): Uint8Array {
  const header = [...PNG_SIGNATURE, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52];
  return new Uint8Array([...header, ...new Array<number>(padding).fill(0x01)]);
}

const bytesOf = (text: string): Uint8Array => new TextEncoder().encode(text);

const IMAGES = uploadPolicy({ maxBytes: 1024, allowedContentTypes: ['image/png', 'image/jpeg'] });

/**
 * An XML document is not inert because it is XML: a browser rendering `application/xml` executes
 * an XHTML-namespaced `<script>` anywhere in it, an SVG-namespaced element likewise, and an
 * `<?xml-stylesheet?>` turns the document into whatever HTML its XSLT emits. Sniffed as plain
 * text, every one of them was accepted under `application/xml` or `text/xml`.
 */
describe('xhtml-namespaced xml is not accepted as application/xml', () => {
  const XML = uploadPolicy({ allowedContentTypes: ['application/xml', 'text/xml'] });
  const upload = (body: string, declaredContentType = 'application/xml') =>
    codeOf(() =>
      validateUpload({ key: 'a/data.xml', declaredContentType, bytes: bytesOf(body) }, XML),
    );

  test.each([
    [
      'an xhtml root',
      '<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><script>alert(1)</script></html>',
    ],
    [
      'an xhtml element deep inside a data document',
      `<?xml version="1.0"?><order>${'<line/>'.repeat(200)}<x:script xmlns:x="http://www.w3.org/1999/xhtml">alert(1)</x:script></order>`,
    ],
    [
      'the namespace spelled with character references',
      '<doc><script xmlns="http&#58;//www.w3.org/1999/&#x78;html">alert(1)</script></doc>',
    ],
    [
      'an xslt stylesheet instruction',
      '<?xml version="1.0"?><?xml-stylesheet type="text/xsl" href="/x.xsl"?><a/>',
    ],
    [
      'an internal entity subset, which can assemble a namespace no scan sees',
      '<!DOCTYPE d [<!ENTITY a "http://www.w3.org/1999/">]><d xmlns:h="&a;xhtml"/>',
    ],
  ])('%s is refused', (_label, body) => {
    expect(upload(body)).toBe('X_STORAGE_TYPE_REJECTED');
    expect(upload(body, 'text/xml')).toBe('X_STORAGE_TYPE_REJECTED');
  });

  test('an svg-namespaced element past the first 512 bytes sniffs as svg', () => {
    const body = `<?xml version="1.0"?><feed>${' '.repeat(600)}<s:svg xmlns:s="http://www.w3.org/2000/svg" onload="alert(1)"/></feed>`;
    expect(sniffContentType(bytesOf(body))).toBe('image/svg+xml');
    expect(upload(body)).toBe('X_STORAGE_TYPE_REJECTED');
  });

  // The namespace is an identity, not a substring: only the whole `xmlns` value decides. A host
  // that merely contains the SVG URI is another namespace and stays an ordinary XML document.
  test.each([
    ['an unprefixed xmlns', '<doc><g xmlns="http://www.w3.org/2000/svg" onload="1"/></doc>'],
    ['an xmlns:prefix', '<doc><s:g xmlns:s="http://www.w3.org/2000/svg" onload="1"/></doc>'],
    ['a Unicode prefix', '<doc><é:g xmlns:é="http://www.w3.org/2000/svg"/></doc>'],
    [
      'a prefix containing U+FEFF',
      '<doc><\ufeff:g xmlns:\ufeff="http://www.w3.org/2000/svg"/></doc>',
    ],
    ['a name ending in U+FEFF', '<doc><g\ufeff xmlns:s="http://www.w3.org/2000/svg"/></doc>'],
    ['XML whitespace', '<doc><g\t\nxmlns:s\r=\t"http://www.w3.org/2000/svg"/></doc>'],
    [
      'a character reference in the URI',
      '<doc><g xmlns="http&#58;//www.w3.org/2000/svg" onload="1"/></doc>',
    ],
    [
      'a character reference in the attribute name',
      '<doc><g xmlns&#58;s="http://www.w3.org/2000/svg" onload="1"/></doc>',
    ],
    [
      'single quotes and whitespace around the equals sign',
      "<doc><g xmlns:s = 'http://www.w3.org/2000/svg' onload='1'/></doc>",
    ],
    [
      'a declaration past the first 512 bytes',
      `<?xml version="1.0"?><feed>${' '.repeat(600)}<g xmlns="http://www.w3.org/2000/svg" onload="1"/></feed>`,
    ],
  ])('the exact SVG namespace still sniffs as svg with %s', (_label, body) => {
    expect(sniffContentType(bytesOf(body))).toBe('image/svg+xml');
    expect(upload(body)).toBe('X_STORAGE_TYPE_REJECTED');
  });

  test.each([
    ['a case-distinct namespace', '<doc><g xmlns="http://www.w3.org/2000/SVG"/></doc>'],
    ['a namespace inside an attribute value', `<doc note=' xmlns="http://www.w3.org/2000/svg"'/>`],
    ['a namespace inside a comment', '<doc><!-- <g xmlns="http://www.w3.org/2000/svg"/> --></doc>'],
    [
      'a longer URI that contains the namespace path',
      '<doc><g xmlns="http://www.w3.org/2000/svg.evil.example" onload="1"/></doc>',
    ],
    [
      'a URI carrying the namespace as a query parameter',
      '<doc xmlns:other="https://evil.example/?ns=http://www.w3.org/2000/svg"><g/></doc>',
    ],
    [
      'a value with trailing text after the namespace',
      '<doc><g xmlns="http://www.w3.org/2000/svg ">data</g></doc>',
    ],
  ])('%s is not classified as svg', (_label, body) => {
    expect(sniffContentType(bytesOf(body))).toBe('text/plain');
    expect(upload(body)).toBe('no-error-thrown');
  });

  test('a long unterminated element name does not stall the namespace scan', () => {
    const body = `<doc>http://www.w3.org/2000/svg<${'a'.repeat(100_000)}`;
    expect(sniffContentType(bytesOf(body))).toBe('text/plain');
  });

  // Attacker input, sniffed on the event loop. The scan was two backtracking patterns: 32 KiB of
  // the first shape took 3 s and every doubling took four times as long. A pass that is linear reads
  // 1 MiB of each in milliseconds, so the bound is far from both and is no measure of the machine.
  const NS = 'http://www.w3.org/2000/svg';
  const MIB = 1024 * 1024;
  const fill = (unit: string): string => unit.repeat(Math.ceil(MIB / unit.length));
  test.each([
    ['spaces inside a tag', `<a>${NS}</a><a${fill(' ')}>`],
    ['spaces, and no namespace', `<a${fill(' ')}>`],
    ['openings of a declaration', `<a>${NS}</a>${fill('<!')}`],
    ['openings of a tag', `<a>${NS}</a>${fill('<a ')}`],
    ['comments that never close', `<a>${NS}</a>${fill('<!-- ')}`],
    ['instructions that never close', `<a>${NS}</a>${fill('<? ')}`],
    ['sections that never close', `<a>${NS}</a>${fill('<![CDATA[')}`],
    ['quotes that never close', `<a>${NS}</a>${fill('<a b="')}`],
    ['alternating quotes', `<a>${NS}</a>${fill(`<a b='" c="' `)}`],
    ['bare attribute names', `<a>${NS}</a><a ${fill('b ')}>`],
    ['equals signs and spaces', `<a>${NS}</a><a ${fill('b = ')}>`],
    ['character references', `<a>${NS}</a>${fill('&#0000')}`],
  ])('%s are read in one pass', (_label, body) => {
    const started = performance.now();
    sniffContentType(bytesOf(body));
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  // A tag scan cannot see an attribute the DTD defaults, nor trust where a subset ends, so a document
  // with a declaration is judged on naming the namespace at all. A browser runs both of these.
  test.each([
    [
      'an attribute default',
      `<!DOCTYPE d [<!ATTLIST script xmlns CDATA #FIXED "${NS}">]><d><script>alert(1)</script></d>`,
    ],
    [
      'an instruction in the subset that opens a comment',
      `<!DOCTYPE d [<?x > <!-- ?>]><d><script xmlns="${NS}">alert(1)</script></d>`,
    ],
  ])('%s cannot hide the namespace', (_label, body) => {
    expect(sniffContentType(bytesOf(body))).toBe('image/svg+xml');
    expect(upload(body)).not.toBe('no-error-thrown');
  });

  // What the browser reads is not what the text shows: an entity of a DTD it ships, and a declared
  // encoding whose lead byte swallows the bracket after it. Chrome ran the script in each.
  const XHTML_DTD = '<!DOCTYPE d PUBLIC "-//W3C//DTD XHTML 1.0 Strict//EN" "x">';
  test.each([
    [
      'an entity of a DTD the browser ships, in the SVG namespace',
      `${XHTML_DTD}<d><script xmlns="http&colon;//www.w3.org/2000/svg">alert(1)</script></d>`,
    ],
    [
      'the same entity in the XHTML namespace',
      `${XHTML_DTD}<d><script xmlns="http&colon;//www.w3.org/1999/xhtml">alert(1)</script></d>`,
    ],
    [
      'a declared encoding of more than one byte',
      `<?xml version="1.0" encoding="GBK"?><d><![CDATA[\u3043]]><!-- ]]><script xmlns="${NS}">alert(1)</script><!-- --></d>`,
    ],
    [
      'the same behind a long declaration',
      `<?xml version="1.0"${' '.repeat(2_000)}encoding = 'Shift_JIS'?><d>\u3043</d>`,
    ],
  ])('%s is refused as a page', (_label, body) => {
    expect(sniffContentType(bytesOf(body))).toBe('text/html');
    expect(upload(body)).not.toBe('no-error-thrown');
  });

  test.each([
    [
      'a document type with only its own five entities',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist><string>a &amp; b &#38; c</string></plist>',
    ],
    [
      'a single-byte encoding',
      '<?xml version="1.0" encoding="ISO-8859-1"?><invoice><name>Jos\u00e9</name></invoice>',
    ],
    [
      'ASCII under any encoding',
      '<?xml version="1.0" encoding="GB18030"?><order><id>1</id></order>',
    ],
  ])('%s is still data', (_label, body) => {
    expect(sniffContentType(bytesOf(body))).toBe('text/plain');
    expect(upload(body)).toBe('no-error-thrown');
  });

  // Zero padding is legal in an XML character reference and a browser decodes it, so a scan that
  // capped the digit count read `&#x000000003a;` as text while the parser read `:`.
  test.each([
    [
      'hex',
      '<doc><script xmlns="http&#x000000003a;//www.w3.org/1999/xhtml">alert(1)</script></doc>',
    ],
    [
      'decimal',
      '<doc><script xmlns="http&#00000000058;//www.w3.org/1999/xhtml">alert(1)</script></doc>',
    ],
  ])('a zero-padded %s character reference cannot hide the namespace', (_label, body) => {
    expect(sniffContentType(bytesOf(body))).toBe('text/html');
    expect(upload(body)).toBe('X_STORAGE_TYPE_REJECTED');
  });

  test('an out-of-range character reference is left as written, not decoded', () => {
    const body = '<doc a="&#x110000;&#99999999999999999999;"/>';
    expect(sniffContentType(bytesOf(body))).toBe('text/plain');
  });

  // A body the sniffer cannot read is not a body it cleared: under an XML type a browser picks
  // the encoding from a BOM or the declaration and runs whatever it decodes.
  const utf16 = (text: string, littleEndian: boolean): Uint8Array => {
    const out = new Uint8Array(2 + text.length * 2);
    out.set(littleEndian ? [0xff, 0xfe] : [0xfe, 0xff]);
    for (let index = 0; index < text.length; index += 1) {
      const code = text.charCodeAt(index);
      out[2 + index * 2] = littleEndian ? code & 0xff : code >> 8;
      out[3 + index * 2] = littleEndian ? code >> 8 : code & 0xff;
    }
    return out;
  };
  const PAGE = '<html xmlns="http://www.w3.org/1999/xhtml"><script>alert(1)</script></html>';

  test('the refusal says the bytes are not UTF-8 text, never that a signature is missing', () => {
    const thrown = (() => {
      try {
        validateUpload(
          { key: 'a/data.xml', declaredContentType: 'application/xml', bytes: utf16(PAGE, true) },
          XML,
        );
      } catch (error) {
        return error;
      }
      return undefined;
    })();
    if (!isStorageError(thrown)) expect.unreachable('an unreadable XML body was accepted');
    expect(thrown.code).toBe('X_STORAGE_TYPE_REJECTED');
    expect(thrown.cause).toContain('not readable UTF-8 text');
    expect(thrown.cause).not.toContain('signature');
    expect(thrown.fix.startsWith('validateUpload({ key: "a/data.xml"')).toBe(true);
  });

  test.each([
    ['UTF-16LE with a BOM', utf16(PAGE, true)],
    ['UTF-16BE with a BOM', utf16(PAGE, false)],
    ['one control byte', new Uint8Array([...bytesOf(PAGE), 0x01])],
    [
      'one byte that is not UTF-8',
      new Uint8Array([...bytesOf(`<?xml version="1.0" encoding="windows-1252"?>${PAGE}`), 0xe9]),
    ],
  ])('a body the sniffer cannot classify (%s) is refused under every XML type', (_label, bytes) => {
    expect(sniffContentType(bytes)).toBeUndefined();
    for (const declaredContentType of ['application/xml', 'text/xml', 'application/rss+xml']) {
      expect(
        codeOf(() =>
          validateUpload(
            { key: 'a/data.xml', declaredContentType, bytes },
            uploadPolicy({ allowedContentTypes: [declaredContentType] }),
          ),
        ),
      ).toBe('X_STORAGE_TYPE_REJECTED');
    }
  });

  test('a plain data document is still accepted as application/xml', () => {
    const body =
      '<?xml version="1.0" encoding="UTF-8"?><invoice xmlns="urn:example:invoice"><total>12</total></invoice>';
    const validated = validateUpload(
      { key: 'a/invoice.xml', declaredContentType: 'application/xml', bytes: bytesOf(body) },
      XML,
    );
    expect(validated.contentType).toBe('application/xml');
  });
});

/**
 * `size > policy.maxBytes` is FALSE when the ceiling is `NaN`, so the one number deciding how much
 * a caller may store stops deciding anything. Measured before the screen landed:
 * `uploadPolicy({ maxBytes: Number.NaN })` accepted a 5,000,016-byte PNG through `validateUpload`,
 * with no error and no log line. `Number(process.env.MAX_UPLOAD_BYTES)` on an unset variable is
 * how it arrives.
 */
describe('the upload ceiling is screened where it is declared', () => {
  test.each([Number.NaN, Number.POSITIVE_INFINITY, -1, 0, 1.5])(
    'refuses maxBytes %p, naming it',
    (maxBytes) => {
      const rendered = codeOf(() => uploadPolicy({ maxBytes }));
      expect(rendered).toContain('X_INVARIANT');
      expect(rendered).toContain('maxBytes');
    },
  );

  test('a real ceiling still builds a policy and still refuses what is over it', () => {
    expect(uploadPolicy({ maxBytes: 1024 }).maxBytes).toBe(1024);
    expect(
      codeOf(() =>
        validateUpload(
          { key: 'a/b.png', declaredContentType: 'image/png', bytes: genuinePng(2048) },
          IMAGES,
        ),
      ),
    ).toBe('X_STORAGE_TOO_LARGE');
  });
});

/**
 * `??` coalesces on `null` as well as `undefined`, so an explicit `null` — what a decoded JSON
 * config carries for a key someone blanked — took the default BEFORE the guard above could refuse
 * it. The mirror of the `NaN` half: one slips past the guard, the other past the default, and both
 * end in a bound nobody chose. `JSON.parse` rather than a literal, because `null` is not in the
 * option's type and this is the caller the bug is about.
 */
describe('an explicitly null upload ceiling is refused, never defaulted', () => {
  test('uploadPolicy({ maxBytes: null }) names maxBytes', () => {
    const fromJson: number = JSON.parse('null');
    let rendered = 'no-error-thrown';
    try {
      uploadPolicy({ maxBytes: fromJson });
    } catch (error) {
      rendered = String(error);
    }
    expect(rendered).toContain('X_INVARIANT');
    expect(rendered).toContain('maxBytes');
  });
});
