// The `oidc-by-hand` row's read of one TypeScript file: where it reaches an issuer's discovery
// document itself. Read as code — a comment, a message or a `fix:` naming the path is none.

import { maskLiterals, stripComments } from '@ultimat3/core';

const PATH = String.raw`\.well-known\/openid-configuration`;
const KEYS = 'jwks_uri';

const blank = (text: string): string => text.replace(/[^\n]/g, ' ');

/** `${ … }`, one brace pair deep: the code inside a template. */
const HOLE = /\$\{((?:[^{}]|\{[^{}]*\})*)\}/g;

/** A literal's code: the bare discovery address or the one key whole, else a template's holes. */
function literalCode(literal: string): string {
  const body = literal.slice(1, -1);
  const said = body.replace(HOLE, '');
  // An address holds no space. One in a sentence, or in a command to run, is prose.
  if (body === KEYS || (new RegExp(PATH).test(said) && !/\s/.test(said))) return literal;
  const quote = literal.charAt(0);
  if (quote !== '`') return `${quote}${blank(body)}${quote}`;
  let out = '';
  let at = 0;
  for (const hole of body.matchAll(HOLE)) {
    out += `${blank(body.slice(at, hole.index))}\${${codeOnly(hole[1] ?? '')}}`;
    at = hole.index + hole[0].length;
  }
  return `${quote}${out}${blank(body.slice(at))}${quote}`;
}

/** `text` with its comments and prose blanked, every line where it was. */
function codeOnly(text: string): string {
  const code = stripComments(text);
  // Outside a literal the path is a page's own text, `<p>{issuer}/.well-known/…</p>`.
  const outside = (part: string): string => part.replace(new RegExp(PATH, 'g'), blank);
  let out = '';
  let at = 0;
  // In the mask a literal is its two quotes and the space between them.
  for (const { index, 0: literal } of maskLiterals(text).matchAll(/(['"`])\s*\1/g)) {
    out += outside(code.slice(at, index)) + literalCode(code.slice(index, index + literal.length));
    at = index + literal.length;
  }
  return out + outside(code.slice(at));
}

/**
 * `{ jwks_uri: url } =`, `({ jwks_uri }: Doc) =>` and `function f({ jwks_uri }) {`: READING it. An
 * annotation runs to its `=` or `)`, commas and all: one repeat over that text, never two in a row.
 */
const ENDS = String.raw`(?:=(?![=>])|\)\s*(?:=>|\{))`;
const BOUND = String.raw`\}\s*(?::[^(){}=]+${ENDS}|(?:,[^(){}=]*\)\s*(?:=>|\{))|${ENDS})`;
const DESTRUCTURED = new RegExp(String.raw`\{[^{}]*${BOUND}`, 'g');

/**
 * Code that SERVES discovery (#1805): the path answered — compared, a `case`, a route key — as a
 * literal or by a constant naming it, or a key set address emitted as a value (`jwks_uri: …`,
 * never a destructured read, a type member or a schema's). A test identity provider does this.
 */
function servesDiscovery(code: string): boolean {
  const answered = new RegExp(
    `(?:===?|\\bcase)\\s*(['"\`])[^'"\`]*${PATH}\\1|(['"\`])[^'"\`]*${PATH}\\2\\s*(?:===?|:)`,
  );
  if (answered.test(code)) return true;
  const emitted = new RegExp(
    String.raw`\b${KEYS}['"]?\s*:\s*(?!(?:string|unknown)\b|[\w$.]+\.(?:string|url)\s*\()[^\s;,}]`,
  );
  if (emitted.test(code.replace(DESTRUCTURED, ''))) return true;
  // An annotation stops at the next `:`, another declaration's: each read to its end is quadratic.
  const named = new RegExp(
    `\\b(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*(?::[^=:]+)?=\\s*(['"\`])[^'"\`]*${PATH}\\2`,
    'g',
  );
  return [...code.matchAll(named)].some(([, name]) => {
    const id = (name ?? '').replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
    return new RegExp(
      `(?:===?|\\bcase)\\s*${id}\\b|\\b${id}\\s*===?|\\[\\s*${id}\\s*\\]\\s*:`,
    ).test(code);
  });
}

/**
 * The key set's address read off the document: `doc.jwks_uri`, `doc['jwks_uri']`, destructured. The
 * last stops at the next key: from each one to the end of a long file is quadratic.
 */
const READ = [
  String.raw`\.\s*${KEYS}\b(?!\s*=(?!=))`,
  String.raw`[\w$)\]](?:\?\.)?\[\s*['"]${KEYS}['"]\s*\]`,
  String.raw`\b${KEYS}\b(?:(?!\b${KEYS}\b)[^{}])*${BOUND}`,
];
/** What asks for an address: `fetch`, an injected `deps.fetch`, a client's `get` or `request`. */
const ASKS = /fetch|\brequest\s*\(|\.get\s*\(/i;
/** The two legs `oidcLogin` returns, wired by hand over a discovered provider. */
const LOGIN = /\boauthLogin\s*\(/;

/**
 * Where `text` first reaches a discovery document by hand, as an index: the path in a file that
 * fetches, `discoverOAuthProvider` feeding an `oauthLogin` of its own, or `jwks_uri` read in any
 * file, a helper of either. `undefined` when nothing does, or when the file is the provider.
 */
export function discoveryByHand(text: string): number | undefined {
  // The three words any of it is written with: most files hold none, and are not masked.
  if (!/openid-configuration|jwks_uri|discoverOAuthProvider/.test(text)) return undefined;
  const code = codeOnly(text);
  if (servesDiscovery(code)) return undefined;
  const signs = [
    ...READ,
    ...(ASKS.test(code) ? [PATH] : []),
    ...(LOGIN.test(code) ? [String.raw`\bdiscoverOAuthProvider\s*\(`] : []),
  ];
  const at = code.search(new RegExp(signs.join('|')));
  return at === -1 ? undefined : at;
}
