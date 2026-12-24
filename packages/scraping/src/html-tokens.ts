// An HTML text as tags and text, by the tokenizer of the HTML standard: quoted and bare attribute
// values, comments, and the elements whose content is text whatever it looks like (`<script>`,
// `<textarea>`). What the tags MEAN together is `html-tree.ts`.
//
// `at` only ever moves forward, and a construct that never ends takes the rest of the input, as it
// does in a browser: an unterminated page is read once and not again per tag.

import { decodeReferences } from './html-references';
import { TEXT_ONLY } from './html-rules';

export type HtmlAttributes = Record<string, string>;

export interface HtmlTokenSink {
  /** Whether the next tag sits inside `<svg>` or `<math>`, where no element holds raw text. */
  foreign(): boolean;
  start(tag: string, attrs: HtmlAttributes, selfClosing: boolean): void;
  end(tag: string): void;
  doctype(): void;
  /** Never empty, and already decoded. */
  text(text: string): void;
}

/** Each matches where it stands, the empty string included. */
const NAME = /[^\t\n\f />]*/y;
const BETWEEN = /[\t\n\f /]*/y;
const SPACE = /[\t\n\f ]*/y;
const ATTRIBUTE = /=?[^\t\n\f />=]*/y;
const UNQUOTED = /[^\t\n\f >]*/y;

const LETTER = /^[a-zA-Z]$/;
const DOCTYPE = /^<!doctype$/i;
const CDATA = '<![CDATA[';

const read = (pattern: RegExp, html: string, at: number): string => {
  pattern.lastIndex = at;
  return pattern.exec(html)?.[0] ?? '';
};

/** The end of each element that holds only text, and whether that text has references to decode. */
const RAW: ReadonlyMap<string, { readonly close: RegExp; readonly decoded: boolean }> = new Map(
  [...TEXT_ONLY].map((tag) => [
    tag,
    {
      close: new RegExp(`</${tag}(?=[\\t\\n\\f />])`, 'gi'),
      decoded: tag === 'title' || tag === 'textarea',
    },
  ]),
);

interface Tag {
  readonly tag: string;
  readonly attrs: HtmlAttributes;
  readonly selfClosing: boolean;
  readonly next: number;
}

/** The tag whose name begins at `at`, or `undefined` when the text ends inside it. */
function readTag(html: string, start: number): Tag | undefined {
  const name = read(NAME, html, start);
  let at = start + name.length;
  // No prototype: `attrs['constructor']` is an attribute here or nothing (`browser-record.ts`).
  const attrs = Object.create(null) as HtmlAttributes;
  for (;;) {
    const between = read(BETWEEN, html, at);
    at += between.length;
    if (at >= html.length) return undefined;
    if (html[at] === '>') {
      return {
        tag: name.toLowerCase(),
        attrs,
        selfClosing: between.endsWith('/'),
        next: at + 1,
      };
    }
    const attribute = read(ATTRIBUTE, html, at);
    at += attribute.length;
    let value = '';
    const equals = at + read(SPACE, html, at).length;
    if (html[equals] === '=') {
      at = equals + 1;
      at += read(SPACE, html, at).length;
      const quote = html[at];
      if (quote === '"' || quote === "'") {
        const end = html.indexOf(quote, at + 1);
        if (end === -1) return undefined;
        value = html.slice(at + 1, end);
        at = end + 1;
      } else {
        value = read(UNQUOTED, html, at);
        at += value.length;
      }
    }
    // The FIRST spelling of an attribute wins, as in a browser.
    const key = attribute.toLowerCase();
    if (!Object.hasOwn(attrs, key)) attrs[key] = decodeReferences(value, true);
  }
}

/** Where the comment, doctype or `<?…>` that opens at `lt` is over. */
function afterDeclaration(html: string, lt: number): number {
  if (!html.startsWith('<!--', lt)) {
    const end = html.indexOf('>', lt + 2);
    return end === -1 ? html.length : end + 1;
  }
  const body = lt + 4;
  // `<!-->` and `<!--->` are whole comments.
  if (html[body] === '>') return body + 1;
  if (html.startsWith('->', body)) return body + 2;
  const close = /--!?>/g;
  close.lastIndex = body;
  return close.exec(html) === null ? html.length : close.lastIndex;
}

export function tokenizeHtml(source: string, sink: HtmlTokenSink): void {
  const html = source.replace(/\r\n?/g, '\n');
  let at = 0;
  const textTo = (end: number, decoded = true): void => {
    const text = html.slice(at, end);
    if (text !== '') sink.text(decoded ? decodeReferences(text, false) : text);
    at = end;
  };
  /** The tag at `lt`, and all of its text when it holds only that. */
  const element = (lt: number, closing: boolean): void => {
    textTo(lt);
    const tag = readTag(html, lt + (closing ? 2 : 1));
    at = tag?.next ?? html.length;
    if (tag === undefined) return;
    if (closing) {
      sink.end(tag.tag);
      return;
    }
    const raw = sink.foreign() ? undefined : RAW.get(tag.tag);
    sink.start(tag.tag, tag.attrs, tag.selfClosing);
    if (tag.tag === 'plaintext') textTo(html.length, false);
    if (raw === undefined) return;
    // One line break after `<textarea>` is the author's layout, not its value.
    if (tag.tag === 'textarea' && html[at] === '\n') at += 1;
    raw.close.lastIndex = at;
    textTo(raw.close.exec(html)?.index ?? html.length, raw.decoded);
  };
  const declaration = (lt: number): void => {
    textTo(lt);
    if (sink.foreign() && html.startsWith(CDATA, lt)) {
      at += CDATA.length;
      const end = html.indexOf(']]>', at);
      textTo(end === -1 ? html.length : end, false);
      if (end !== -1) at = end + 3;
      return;
    }
    if (DOCTYPE.test(html.slice(lt, lt + 9))) sink.doctype();
    at = afterDeclaration(html, lt);
  };
  while (at < html.length) {
    const lt = html.indexOf('<', at);
    const next = lt === -1 ? '' : (html[lt + 1] ?? '');
    const closing = next === '/';
    if (lt === -1) textTo(html.length);
    else if (LETTER.test(closing ? (html[lt + 2] ?? '') : next)) element(lt, closing);
    else if (next === '!' || next === '?' || (closing && lt + 2 < html.length)) declaration(lt);
    // A `<` that opens nothing is a character: `1 < 2`.
    else textTo(lt + 1);
  }
}
