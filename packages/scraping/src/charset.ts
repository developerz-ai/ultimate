// Which charset a fetched page is written in, and its text. One decision, in the order a browser
// makes it (WHATWG "encoding sniffing algorithm"): byte order mark, the transport's `content-type`,
// what the page's first bytes declare, then UTF-8 — so the HTTP leg reads what the browser leg reads.

/** How far a page is searched for its own declaration: the bound the standard states. */
const PRESCAN_BYTES = 1_024;

/** `charset=x`, quoted or not — in a `content-type` header and in a `<meta>` pragma's `content`. */
const CHARSET = /charset\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s;"']+))/i;
/** An XML declaration opens the document, and nothing else may precede it. */
const XML_DECLARATION = /^<\?xml\s[^>]*?\bencoding\s*=\s*(?:"([^"]*)"|'([^']*)')/;

const firstGroup = (match: RegExpExecArray | null): string | undefined =>
  match?.slice(1).find((group) => group !== undefined);

/** The decoder a label names, or `undefined`: a label the runtime does not know names nothing. */
function decoderFor(label: string | undefined): TextDecoder | undefined {
  if (label === undefined) return undefined;
  try {
    return new TextDecoder(label);
  } catch {
    return undefined;
  }
}

/** The encoding a byte order mark proves; `TextDecoder` then drops the mark itself. */
function markedAs(bytes: Uint8Array): string | undefined {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return 'utf-8';
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return 'utf-16be';
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return 'utf-16le';
  return undefined;
}

/**
 * A label read out of the page's own bytes. It was legible as ASCII, so UTF-16 cannot be true and
 * reads as UTF-8; `x-user-defined` reads as windows-1252. Both are the standard's own rows.
 */
function declared(label: string | undefined): TextDecoder | undefined {
  const decoder = decoderFor(label);
  if (decoder?.encoding.startsWith('utf-16') === true) return new TextDecoder('utf-8');
  return decoder?.encoding === 'x-user-defined' ? new TextDecoder('windows-1252') : decoder;
}

/** The first `<meta>` naming a charset the runtime knows. The platform's parser: a comment is none. */
function metaDecoder(head: string): TextDecoder | undefined {
  let found: TextDecoder | undefined;
  try {
    new HTMLRewriter()
      .on('meta', {
        element(meta) {
          if (found !== undefined) return;
          const pragma = meta.getAttribute('http-equiv')?.trim().toLowerCase() === 'content-type';
          const label =
            meta.getAttribute('charset') ??
            (pragma ? firstGroup(CHARSET.exec(meta.getAttribute('content') ?? '')) : undefined);
          found = declared(label);
        },
      })
      .transform(head);
  } catch {
    // Markup the parser gives up on: whatever it had found by then stands.
  }
  return found;
}

/**
 * What the page says of itself. A `<meta>` counts in HTML alone — JSON may quote one — where an XML
 * declaration is unmistakable: it opens the body or it is not one.
 */
function pageDecoder(bytes: Uint8Array, contentType: string): TextDecoder | undefined {
  const type = contentType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  const isHtml = type === '' || type.includes('html');
  // One character per byte, so the declaration is legible whatever the rest is written in.
  const head = new TextDecoder('windows-1252').decode(bytes.subarray(0, PRESCAN_BYTES));
  return (
    (isHtml ? metaDecoder(head) : undefined) ?? declared(firstGroup(XML_DECLARATION.exec(head)))
  );
}

/** A body's text, in the charset it was written in. Never throws: bytes that do not fit read `�`. */
export function decodePage(bytes: Uint8Array, contentType: string | null): string {
  const type = contentType ?? '';
  const decoder =
    decoderFor(markedAs(bytes)) ??
    decoderFor(firstGroup(CHARSET.exec(type))) ??
    pageDecoder(bytes, type) ??
    new TextDecoder('utf-8');
  return decoder.decode(bytes);
}
