// HTML and XML markup: comments, tags, attribute names and values. Text between tags is plain.
// An attribute name's length is bounded: its lookahead is retried from every word of a long run.

import { defineLanguage } from '../highlight';

export const htmlLanguage = /* @__PURE__ */ defineLanguage(
  'html',
  [
    { kind: 'comment', pattern: /<!--[\s\S]*?(?:-->|$)/ },
    { kind: 'meta', pattern: /<!doctype[^>\n]*>?/i },
    { kind: 'tag', pattern: /<\/?[a-z][\w:-]*|\/?>/i },
    { kind: 'string', pattern: /"[^"\n]*"?|'[^'\n]*'?/ },
    { kind: 'attribute', pattern: /\b[a-z_:][\w:.-]{0,127}(?==)/i },
    { kind: 'operator', pattern: /=/ },
  ],
  ['xml', 'svg', 'xhtml'],
);
