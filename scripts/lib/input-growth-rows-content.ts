// Readers of what a stranger writes or uploads: Markdown and code, a file's bytes, a mail, another
// site's page, a model's answer. Often read again for every visitor, and in that visitor's browser.

import { neutraliseFences } from '../../packages/ai/src/prompt-fence';
import { chunkDocument } from '../../packages/ai/src/rag';
import { parseJsonish } from '../../packages/ai/src/respond';
import { decodeSse, MAX_FRAME_CHARS } from '../../packages/ai/src/sse';
import { parseToolArguments } from '../../packages/ai/src/tool-arguments';
import { escapeHtml } from '../../packages/core/src/html-escape';
import { probeImage, sniffImageFormat } from '../../packages/core/src/image/probe';
import { probeSvg } from '../../packages/core/src/image/probe-svg';
import { safeUrl } from '../../packages/core/src/safe-url';
import { addressSpec, hasNonAsciiAddrSpec } from '../../packages/mail/src/mime';
import { DEFAULT_MIME_LIMITS, parseMime } from '../../packages/mail/src/mime-parse';
import { parseAddressList } from '../../packages/mail/src/mime-parse-address';
import { decodeCharset, decodeTransfer } from '../../packages/mail/src/mime-parse-decode';
import {
  decodeWords,
  parseHeaderSection,
  parseStructured,
} from '../../packages/mail/src/mime-parse-headers';
import { decodePage } from '../../packages/scraping/src/charset';
import { htmlAccessibility } from '../../packages/scraping/src/html-a11y';
import { queryHtml } from '../../packages/scraping/src/html-query';
import { DEFAULT_HTTP_MAX_BYTES } from '../../packages/scraping/src/http';
import { parseRobots, robotsAllows } from '../../packages/scraping/src/robots';
import { DEFAULT_ROBOTS_MAX_BYTES } from '../../packages/scraping/src/robots-fetch';
import { blankPasswordFields, redactSecrets, secretBag } from '../../packages/scraping/src/secrets';
import { cookiesSetBy } from '../../packages/scraping/src/set-cookie';
import { uploadExtension } from '../../packages/storage/src/attachment';
import { variantSourceOf } from '../../packages/storage/src/image';
import { sniffIsoBmff } from '../../packages/storage/src/iso-bmff';
import { isSafeKey } from '../../packages/storage/src/path';
import {
  DEFAULT_MAX_UPLOAD_BYTES,
  normalizeContentType,
  sniffContentType,
} from '../../packages/storage/src/upload';
import { normalizeQuery } from '../../packages/ui/src/components/combobox-filter';
import { rankOptions } from '../../packages/ui/src/components/rank-options';
import { parseAnsi } from '../../packages/ui/src/content/ansi';
import { headingIds } from '../../packages/ui/src/content/heading-slug';
import { highlight } from '../../packages/ui/src/content/highlight';
import { diffLanguage } from '../../packages/ui/src/content/languages/diff';
import { htmlLanguage } from '../../packages/ui/src/content/languages/html';
import { jsonLanguage } from '../../packages/ui/src/content/languages/json';
import { shellLanguage } from '../../packages/ui/src/content/languages/shell';
import { sqlLanguage } from '../../packages/ui/src/content/languages/sql';
import { tsLanguage } from '../../packages/ui/src/content/languages/ts';
import { yamlLanguage } from '../../packages/ui/src/content/languages/yaml';
import { lineDiff } from '../../packages/ui/src/content/line-diff';
import { parseMarkdown } from '../../packages/ui/src/content/markdown-parse';
import { MARKDOWN_MAX_CHARS } from '../../packages/ui/src/content/markdown-tree';
import { parseUnifiedPatch } from '../../packages/ui/src/content/unified-patch';
import type { InputRow } from './input-growth-row';
import { BODY_LIMIT, HEADER_LIMIT, octets, settle, utf8 } from './input-growth-row';

/** A page's own names differ, and one pump repeated is one name: each `§` becomes the next number. */
const numbered = (text: string): string => {
  let at = 0;
  return text.replaceAll('§', () => {
    at += 1;
    return String(at);
  });
};

/**
 * `long` as a style and as a tag, over paragraphs that grow with it. A shape is one pump after a
 * fixed start, so of two parts that are slow together it only ever makes one long.
 */
const overMany = (long: string): string =>
  `<div style="${long}"><p><b ${long}>${'<p><b>x'.repeat(long.length / 4)}`;

const LANGUAGES = {
  diff: diffLanguage,
  html: htmlLanguage,
  json: jsonLanguage,
  shell: shellLanguage,
  sql: sqlLanguage,
  ts: tsLanguage,
  yaml: yamlLanguage,
} as const;

/** `highlight()` states no cap of its own; what reaches it is a fenced block or a whole file. */
const highlighters: readonly InputRow[] = Object.entries(LANGUAGES).map(([name, language]) => ({
  name: `Code highlighted as ${name}`,
  reads: ['packages/ui/src/content/highlight.ts#highlight'],
  also: [`packages/ui/src/content/languages/${name}.ts`],
  limit: MARKDOWN_MAX_CHARS,
  run: (text) => highlight(text, language),
  pumps: ['a.', 'a:', 'a-', '"\\', '${', '$('],
}));

const SCRAPE_SECRETS = secretBag(['A', 'B'], (name) =>
  name === 'A' ? 'hunter2/with space' : 'café-"42"\\x',
);

const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';
const XML_PUMPS = [
  '<',
  '<a',
  '<a ',
  '<a>',
  '<=',
  '</',
  '</a>',
  '<a b="',
  "<a b='",
  'b="c" ',
  ' xmlns:a="b"',
  '&#x68;',
  '&#0',
  '&amp;',
  '<!',
  '<!--',
  '-->',
  '<?',
  '?>',
  '<![CDATA[',
  ']]>',
  'encoding=',
  '\u3043',
] as const;

export const CONTENT_ROWS: readonly InputRow[] = [
  {
    name: 'Markdown',
    reads: [
      'packages/ui/src/content/markdown-parse.ts#parseMarkdown',
      'packages/ui/src/content/markdown-inline.ts#parseInline',
      'packages/ui/src/content/heading-slug.ts#headingIds',
    ],
    limit: MARKDOWN_MAX_CHARS,
    run: (text) => headingIds(parseMarkdown(text)),
    starts: ['# a', '- ', '> ', '```', 'a|b\n-|-\n', '[a](', '    '],
    pumps: [
      ' #',
      '\n- ',
      '\n> ',
      '\n  - a',
      '# a\n',
      '|-',
      '|a',
      '[a](b)',
      '![',
      '**a',
      '*a*',
      '<http://a',
      'www.',
    ],
  },
  ...highlighters,
  {
    name: 'Terminal output with ANSI escapes',
    reads: ['packages/ui/src/content/ansi.ts#parseAnsi'],
    limit: BODY_LIMIT,
    run: parseAnsi,
    starts: ['\u001b[', '\u001b['],
    pumps: ['\u001b[31ma', '\u001b[', '1;', '\r', '\u001b'],
  },
  {
    name: 'A unified patch, and two texts compared',
    reads: [
      'packages/ui/src/content/unified-patch.ts#parseUnifiedPatch',
      'packages/ui/src/content/line-diff.ts#lineDiff',
    ],
    limit: MARKDOWN_MAX_CHARS,
    run: (text) => {
      parseUnifiedPatch(text);
      lineDiff(text, `${text.slice(0, text.length / 2)}z${text.slice(text.length / 2)}`);
    },
    starts: ['@@ -1 +1 @@\n'],
    pumps: ['-a\n+b\n', '+a\n', '@@ -1 +1 @@\n', '@@ -'],
  },
  {
    name: 'What is typed into a combobox',
    reads: [
      'packages/ui/src/components/combobox-filter.ts#normalizeQuery',
      'packages/ui/src/components/rank-options.ts#rankOptions',
    ],
    limit: BODY_LIMIT,
    run: (text) => {
      normalizeQuery(text);
      rankOptions(
        [
          { value: 'a', label: 'aaaa bbbb' },
          { value: 'b', label: text },
        ],
        text,
      );
    },
  },
  {
    name: 'An uploaded body, sniffed for its type',
    reads: [
      'packages/storage/src/upload.ts#sniffContentType',
      'packages/storage/src/svg-namespace.ts#hasSvgNamespace',
      'packages/storage/src/svg-namespace.ts#decodeCharacterReferences',
      'packages/storage/src/iso-bmff.ts#sniffIsoBmff',
      'packages/core/src/image/probe.ts#sniffImageFormat',
    ],
    limit: DEFAULT_MAX_UPLOAD_BYTES,
    run: (text) => {
      const bytes = utf8(text);
      sniffImageFormat(bytes);
      sniffIsoBmff(bytes);
      sniffContentType(bytes);
    },
    starts: [
      '<a',
      '<a ',
      '<?xml ',
      '<!DOCTYPE d ',
      '<!DOCTYPE d [',
      // The namespace as text sends the reader on to ask whether a tag declares it.
      `<a>${SVG_NAMESPACE}</a><a `,
      `<!--${SVG_NAMESPACE}-->`,
    ],
    pumps: XML_PUMPS,
  },
  {
    name: 'An SVG measured, and an image header',
    reads: [
      'packages/core/src/image/probe-svg.ts#probeSvg',
      'packages/core/src/image/probe.ts#probeImage',
    ],
    limit: DEFAULT_MAX_UPLOAD_BYTES,
    run: (text) => {
      const bytes = utf8(text);
      settle(() => probeSvg(bytes));
      settle(() => probeSvg(utf8(`<svg width="${text}" height="1">`)));
      settle(() => probeSvg(utf8(`<svg viewBox="${text}">`)));
      settle(() => probeImage(octets(`\x89PNG\r\n\x1a\n${text}`)));
      settle(() => probeImage(octets(`\xff\xd8${text}`)));
    },
    starts: ['<svg ', '<svg width="', '<svg viewBox="0 0 1 1'],
    pumps: [...XML_PUMPS, '\xff\xe0\0\x02', '\xff'],
  },
  {
    name: 'A file name, a storage key and a declared type',
    reads: [
      'packages/storage/src/attachment.ts#uploadExtension',
      'packages/storage/src/path.ts#isSafeKey',
      'packages/storage/src/image.ts#variantSourceOf',
      'packages/storage/src/upload.ts#normalizeContentType',
    ],
    limit: HEADER_LIMIT,
    run: (text) => [
      uploadExtension(text),
      isSafeKey(text),
      variantSourceOf(text),
      normalizeContentType(text),
    ],
    starts: ['con'],
    pumps: ['/', '../', '@', '@r', '.a', 'con.'],
  },
  {
    name: 'Text and links written into a page',
    reads: ['packages/core/src/html-escape.ts#escapeHtml', 'packages/core/src/safe-url.ts#safeUrl'],
    limit: BODY_LIMIT,
    run: (text) => [escapeHtml(text), safeUrl(text, 'href')],
    starts: ['java', 'javascript:'],
  },
  {
    name: 'An inbound mail',
    reads: ['packages/mail/src/mime-parse.ts#parseMime'],
    also: ['packages/mail/src/mime-parse-decode.ts'],
    limit: DEFAULT_MIME_LIMITS.maxBytes,
    run: (text) => parseMime(utf8(text)),
    starts: [
      'A: b\r\n',
      'Content-Type: multipart/mixed; boundary=b\r\n\r\n',
      'Content-Transfer-Encoding: quoted-printable\r\n\r\n',
      'Content-Transfer-Encoding: base64\r\n\r\n',
    ],
    pumps: [
      '\r\n',
      '--b\r\n',
      '--b\r\n\r\nx\r\n',
      '\r\n--',
      '=\r\n',
      '=4',
      '= ',
      'a: b\r\n',
      '--b ',
    ],
  },
  {
    name: 'The headers of an inbound mail',
    reads: [
      'packages/mail/src/mime-parse-headers.ts#parseHeaderSection',
      'packages/mail/src/mime-parse-headers.ts#decodeWords',
      'packages/mail/src/mime-parse-headers.ts#parseStructured',
      'packages/mail/src/mime-parse-address.ts#parseAddressList',
      'packages/mail/src/mime-parse-decode.ts#decodeTransfer',
      'packages/mail/src/mime-parse-decode.ts#decodeCharset',
      'packages/mail/src/mime.ts#addressSpec',
      'packages/mail/src/mime.ts#hasNonAsciiAddrSpec',
    ],
    limit: DEFAULT_MIME_LIMITS.maxHeaderBytes,
    run: (text) => {
      decodeWords(text);
      settle(() => parseStructured(text));
      settle(() => parseAddressList(text));
      settle(() => decodeTransfer(text, 'quoted-printable'));
      settle(() => decodeTransfer(text, 'base64'));
      settle(() => decodeCharset(utf8(text), 'utf-8'));
      addressSpec(text);
      hasNonAsciiAddrSpec(text);
      settle(() => parseHeaderSection(`a: ${text}`, DEFAULT_MIME_LIMITS.maxHeaderBytes * 2));
    },
    starts: ['a; ', 'a; b="', '=?utf-8?Q?', '"', 'a <a@b>', '('],
    pumps: [
      '=?utf-8?Q?a?= ',
      '=?',
      ';a*0=b',
      '; a=b',
      '"a\\"(',
      '<a@b>,',
      'a@b, ',
      '\r\n ',
      '(',
      '\\',
    ],
  },
  {
    name: 'A page read back from another site',
    reads: [
      'packages/scraping/src/html-query.ts#queryHtml',
      'packages/scraping/src/html-a11y.ts#htmlAccessibility',
      'packages/scraping/src/html-tree.ts#parseHtml',
      'packages/scraping/src/html-tokens.ts#tokenizeHtml',
      'packages/scraping/src/html-references.ts#decodeReferences',
      'packages/scraping/src/secrets.ts#blankPasswordFields',
    ],
    also: [
      'packages/scraping/src/html-document.ts',
      'packages/scraping/src/html-formatting.ts',
      'packages/scraping/src/html-rules.ts',
      'packages/scraping/src/html-visible.ts',
    ],
    limit: DEFAULT_HTTP_MAX_BYTES,
    run: async (shape) => {
      const text = numbered(shape);
      blankPasswordFields(text);
      await queryHtml(text, 'a');
      await htmlAccessibility(text, 'a', 25);
      await htmlAccessibility(text, 'input', text.length);
      await queryHtml(overMany(text.slice(0, text.length / 4)), 'p');
    },
    starts: ['<input ', '<a>', '<a style="'],
    pumps: [
      '<a>',
      '<a>b',
      '<a>b</a>',
      '<input ',
      '<input value=',
      ' type=password',
      'value="',
      '<label for=a>',
      '<label>a <input></label>',
      '<input id=i§>',
      '<label for=i>a</label>',
      ' a="b"',
      '<div>',
      '<b><p>',
      '<p><b>x',
      '<a><div></a>',
      '<table><div>',
      '<svg><g>',
      '&amp',
      '<!-',
      'color:red;',
      '<html a§>',
      '<b a§><p>x',
      ' a§=b',
      '<a id=i§>',
      '&z§;',
    ],
  },
  {
    name: "Another site's page bytes, its content type and the cookies it sets",
    reads: [
      'packages/scraping/src/charset.ts#decodePage',
      'packages/scraping/src/set-cookie.ts#cookiesSetBy',
    ],
    limit: DEFAULT_HTTP_MAX_BYTES,
    run: (text) => {
      const bytes = utf8(text);
      decodePage(bytes, 'text/html');
      decodePage(bytes, text);
      const headers = new Headers({ 'set-cookie': text.slice(0, HEADER_LIMIT) });
      cookiesSetBy(headers, 'https://a.test/b', new Date(0));
    },
    starts: ['<?xml ', '<meta charset="', 'text/html; charset', 'a=b; expires=', 'a=b; domain='],
    pumps: ['<meta charset=x>', 'charset=', 'charset ', '; a=b', '; expires=1', '1 ', '1:1:1 '],
  },
  {
    name: "Another site's robots.txt",
    reads: ['packages/scraping/src/robots.ts#parseRobots'],
    limit: DEFAULT_ROBOTS_MAX_BYTES,
    run: (text) => robotsAllows(parseRobots(text, 'a'), '/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa?b'),
    starts: ['user-agent: *\ndisallow: /'],
    pumps: ['*a', '*', 'disallow: /a\n', 'user-agent: b\n', 'user-agent: b\ndisallow: /a\n'],
  },
  {
    name: "A model's answer",
    reads: [
      'packages/ai/src/respond.ts#parseJsonish',
      'packages/ai/src/tool-arguments.ts#parseToolArguments',
      'packages/ai/src/sse.ts#decodeSse',
    ],
    limit: MAX_FRAME_CHARS,
    run: (text) => {
      settle(() => parseJsonish(text));
      settle(() => parseToolArguments(text));
      decodeSse(text);
    },
    starts: ['```json\n', '{"a":"', 'data: '],
    pumps: ['data: a\n\n', 'data: a\n', '```', '```\n', '{', '{}', '}'],
  },
  {
    name: 'A document put in a prompt',
    reads: [
      'packages/ai/src/prompt-fence.ts#neutraliseFences',
      'packages/ai/src/rag.ts#chunkDocument',
    ],
    limit: BODY_LIMIT,
    run: (text) => {
      neutraliseFences(text, ['document', 'post_body']);
      chunkDocument({ id: 'a', text, size: 64, overlap: 8 });
    },
    starts: ['<', '</document'],
    pumps: ['</document>', '</ document', '</', '< ', 'a. ', '.', 'a\n\n', '. '],
  },
  {
    name: 'A text searched for a secret',
    reads: ['packages/scraping/src/secrets.ts#redactSecrets'],
    also: ['packages/scraping/src/secret-search.ts', 'packages/scraping/src/secret-spellings.ts'],
    limit: 262_144,
    run: (text) => {
      redactSecrets(text, SCRAPE_SECRETS);
    },
    starts: ['&#', '\\u{', 'hunter2'],
    pumps: ['\\', '&amp;', '%25', '&#0', '%C3', 'hunter2%2Fwith+spac', '&n1;'],
  },
];
