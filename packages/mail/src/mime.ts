// Single responsibility: serialise a `MailMessage` into the raw RFC 5322 / MIME text the SMTP
// transport writes to `DATA` — header order, RFC 2047 subject encoding, header folding and
// quoted-printable body encoding. Pure: no I/O, no clock read beyond the `Date` it is given.

import { instant, toZoned, UTC } from '@ultimat3/time';
import { base64Utf8 } from './base64';
import { type MailMessage, messageHeaders } from './driver';
import { headerInvalid } from './errors';

export interface MimeOptions {
  /** `Postly <no-reply@postly.test>` or a bare `no-reply@postly.test`. */
  readonly from: string;
  /** The full `Message-ID` header value, angle brackets included: `<abc@postly.test>`. */
  readonly messageId: string;
  readonly date: Date;
  /** multipart boundary token; the driver generates it. */
  readonly boundary: string;
}

const CRLF = '\r\n';
/** RFC 5322's soft line-fold target for headers. */
const MAX_FOLD_LINE = 78;
/** RFC 5322's hard one: a server refuses a longer line, or cuts it. */
const MAX_LINE = 998;
/** RFC 2047: a header line holding an encoded-word may not exceed this. */
const MAX_ENCODED_LINE = 76;
/** RFC 2045's hard line-length cap for quoted-printable, the trailing `=` included. */
const MAX_QP_LINE = 76;
/** RFC 2047: an encoded-word (prefix + payload + suffix) may not exceed this. */
const MAX_ENCODED_WORD = 75;
const ENCODED_WORD_PREFIX = '=?UTF-8?B?';
const ENCODED_WORD_SUFFIX = '?=';
/** The largest byte chunk whose base64 form still fits an encoded-word of `width` characters. */
const chunkBytes = (width: number): number =>
  Math.floor((width - ENCODED_WORD_PREFIX.length - ENCODED_WORD_SUFFIX.length) / 4) * 3;
/** What stands before a value on a continuation line: the one space folding leaves there. */
const CONTINUATION_LEAD = 1;

const WEEKDAY_NAMES = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] as const;
const MONTH_NAMES = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;

/** The complete RFC 5322 message: headers, blank line, multipart/alternative body. CRLF throughout. */
export function buildMimeMessage(message: MailMessage, options: MimeOptions): string {
  const headerLines: string[] = [];
  // Every header goes through one gate, so the CR/LF injection check cannot be forgotten by
  // whichever header is added next. The check runs on the RAW value: encoding first would let a
  // non-ASCII subject hide a line break inside an encoded word instead of refusing it, so the
  // same input would be accepted or rejected depending on whether it happened to be ASCII.
  const header = (
    name: string,
    value: string | readonly string[],
    mode: HeaderMode = 'verbatim',
  ): void => {
    // An ARRAY is checked element by element and joined here, never joined by the caller: the
    // check has to see the raw address, and `', '` introduces no line break of its own.
    const parts = typeof value === 'string' ? [value] : value;
    for (const part of parts) {
      if (part.includes('\r') || part.includes('\n')) throw headerInvalid(name, message.mailId);
      // The MAILBOX, not the phrase: `encodeAs` has an RFC 2047 encoding for the display name and
      // none for the addr-spec, and this package negotiates no SMTPUTF8 — so a UTF-8 mailbox would
      // go out as raw 8-bit octets in a header AND in the envelope beside it.
      if (mode === 'address' && hasNonAsciiAddrSpec(part))
        throw headerInvalid(name, message.mailId, 'non-ascii');
    }
    // The first part shares its line with the field name; every later one can open its own.
    const wired = parts.map((part, index) =>
      encodeAs(mode, part, index === 0 ? name.length + 2 : CONTINUATION_LEAD),
    );
    headerLines.push(foldHeaderLine(name, wired.join(', ')));
  };

  header('From', options.from, 'address');
  header('To', message.to, 'address');
  if (message.cc !== undefined && message.cc.length > 0) header('Cc', message.cc, 'address');
  header('Subject', message.subject, 'value');
  header('Date', rfc5322Date(options.date));
  header('Message-ID', options.messageId);
  header('MIME-Version', '1.0');
  // RFC 8058 one-click unsubscribe and friends: computed once in driver.ts so there is exactly one
  // place that decides which of these headers a message gets. `Reply-To` is an ADDRESS and takes
  // the address path — it went out verbatim, a non-ASCII display name as raw 8-bit octets.
  for (const [name, value] of Object.entries(messageHeaders(message))) {
    header(name, value, ADDRESS_HEADERS.has(name) ? 'address' : 'verbatim');
  }
  header('Content-Type', `multipart/alternative; boundary="${options.boundary}"`);

  return `${headerLines.join(CRLF)}${CRLF}${CRLF}${buildBody(message, options.boundary)}`;
}

/** multipart/alternative: text first, html second — clients render the last part they understand. */
function buildBody(message: MailMessage, boundary: string): string {
  return (
    `--${boundary}${CRLF}` +
    bodyPart('text/plain', message.text) +
    `--${boundary}${CRLF}` +
    bodyPart('text/html', message.html) +
    `--${boundary}--${CRLF}`
  );
}

function bodyPart(contentType: string, text: string): string {
  return (
    `Content-Type: ${contentType}; charset=utf-8${CRLF}` +
    `Content-Transfer-Encoding: quoted-printable${CRLF}` +
    CRLF +
    `${quotedPrintable(text)}${CRLF}`
  );
}

/** The computed headers (`messageHeaders`) whose value is an address, not a 7-bit token. */
const ADDRESS_HEADERS: ReadonlySet<string> = new Set(['Reply-To']);

/**
 * How a header VALUE reaches the wire. `verbatim` is a value that is 7-bit by construction (a
 * date, a boundary, a message id); `value` is RFC 2047 over the whole string; `address` encodes
 * only the display phrase, because the commas, angle brackets and addr-specs around it are what
 * make the line an address list and a base64 blob is none of those.
 */
type HeaderMode = 'verbatim' | 'value' | 'address';

function encodeAs(mode: HeaderMode, value: string, lead: number): string {
  if (mode === 'verbatim') return value;
  if (mode === 'value') return encodeHeaderValue(value, lead);
  return encodeAddressPhrase(value, lead);
}

/**
 * `José Muñoz <jose@x.test>` -> `=?UTF-8?B?…?= <jose@x.test>`. Non-ASCII in an unencoded header is
 * an 8-bit octet on a wire this package never negotiates SMTPUTF8 for, so it is the display name
 * that gets encoded — the addr-spec is copied through untouched, because a mailbox is the
 * server's to parse and an encoded word is not one. An address with no phrase, or an ASCII
 * phrase with no special in it, comes back byte-identical; an ASCII phrase holding one is quoted,
 * and one with a run no fold could break is encoded, as `encodeHeaderValue` does for a subject.
 *
 * The MAILBOX is a different question and `hasNonAsciiAddrSpec` is where it is asked: RFC 2047
 * encoded words are legal in a phrase and nowhere else, so there is no encoding this function
 * could apply to it. `buildMimeMessage` refuses one before it reaches this line.
 */
export function encodeAddressPhrase(address: string, lead = CONTINUATION_LEAD): string {
  const match = ADDRESS_SPEC.exec(address);
  if (match === null) return address;
  const phrase = address.slice(0, match.index).trim();
  if (phrase === '') return address;
  const quoted = needsQuoting(phrase)
    ? `"${phrase.replace(/["\\]/g, (char) => `\\${char}`)}"`
    : phrase;
  // Measured as it would be sent: the escapes count towards the line too.
  if (!isPureAscii(phrase) || hasUnfoldableRun(quoted, lead)) {
    return `${encodedWords(unquoted(phrase), lead)} <${match[1] ?? ''}>`;
  }
  return quoted === phrase ? address : `${quoted} <${match[1] ?? ''}>`;
}

/**
 * RFC 5322 `specials` that end an atom, `.` aside (`obs-phrase` admits it, and `Jane Q. Doe` is
 * every client's ordinary output). Unquoted, `Doe, Jane <jane@x.test>` is TWO list entries to the
 * receiver — `Doe` and `Jane <jane@x.test>` — so the phrase is quoted rather than sent as written.
 */
const PHRASE_SPECIALS = /[(),:;<>@[\]\\"]/;

/** A phrase that is already one whole quoted-string is the caller's own quoting, left alone. */
const QUOTED_PHRASE = /^"(?:[^"\\]|\\.)*"$/;

const needsQuoting = (phrase: string): boolean =>
  !QUOTED_PHRASE.test(phrase) && PHRASE_SPECIALS.test(phrase);

/** The name inside a quoted phrase. An encoded word is text: quotes sent inside one are displayed. */
const unquoted = (phrase: string): string =>
  QUOTED_PHRASE.test(phrase) ? phrase.slice(1, -1).replace(/\\(.)/g, '$1') : phrase;

/**
 * Whether the MAILBOX half of an address carries a byte this package cannot put on the wire.
 *
 * SMTPUTF8 (RFC 6531) is what makes a non-ASCII addr-spec legal, and `smtp-client.ts` negotiates
 * no such thing — so a UTF-8 mailbox reaches `MAIL FROM:<…>` and `RCPT TO:<…>` as raw 8-bit
 * octets, which a conforming server MAY reject. Refused rather than sent, and refused at both
 * gates: the message gate (`buildMimeMessage`) and the envelope gate (`envelopeAddress`), because
 * the two write different wire formats and a check on one says nothing about the other. The
 * PHRASE is untouched — `encodeAddressPhrase` has an encoding for that half and this is the half
 * it has none for.
 */
export function hasNonAsciiAddrSpec(address: string): boolean {
  return !isPureAscii(addressSpec(address));
}

/** The trailing `<addr-spec>` of an address, which is the boundary between phrase and mailbox. */
const ADDRESS_SPEC = /<([^<>]+)>\s*$/;

/** `Postly <no-reply@postly.test>` -> `no-reply@postly.test`. A bare address is returned as-is. */
export function addressSpec(address: string): string {
  const match = ADDRESS_SPEC.exec(address);
  return match?.[1] ?? address;
}

/** The domain half of an address spec, for building a `Message-ID`. */
export function addressDomain(address: string): string {
  const spec = addressSpec(address);
  const at = spec.lastIndexOf('@');
  return at === -1 ? spec : spec.slice(at + 1);
}

/**
 * RFC 2047 `=?UTF-8?B?…?=` when the value is not pure ASCII — or is ASCII with a run no fold could
 * break, which would leave as one line past the 998 a server accepts — otherwise the value
 * unchanged. `lead` is how much of its first line is taken, so the first word is cut to fit beside
 * the field name: a full-width one did not, and there is no fold point in front of it.
 */
export function encodeHeaderValue(value: string, lead = CONTINUATION_LEAD): string {
  return isPureAscii(value) && !hasUnfoldableRun(value, lead) ? value : encodedWords(value, lead);
}

function encodedWords(value: string, lead: number): string {
  // Encoded-words are joined by a plain space, not a hard fold: RFC 2047 says any linear
  // whitespace between adjacent encoded-words is discarded on decode, so `foldHeaderLine`
  // is free to turn that space into a CRLF continuation later without changing the meaning.
  return utf8Chunks(value, chunkBytes(Math.min(MAX_ENCODED_WORD, MAX_ENCODED_LINE - lead)))
    .map((chunk) => `${ENCODED_WORD_PREFIX}${base64Utf8(chunk)}${ENCODED_WORD_SUFFIX}`)
    .join(' ');
}

const hasUnfoldableRun = (value: string, lead: number): boolean =>
  value.split(' ').some((run) => run.length > MAX_LINE - lead);

/**
 * Splits `text` on whole code points so no chunk's UTF-8 form exceeds an encoded-word — the first
 * one no more than `firstBytes`, what is left of the line it shares with the field name.
 */
function utf8Chunks(text: string, firstBytes: number): string[] {
  const encoder = new TextEncoder();
  const chunks: string[] = [];
  const full = chunkBytes(MAX_ENCODED_WORD);
  let chunk = '';
  let bytes = 0;
  for (const char of text) {
    const charBytes = encoder.encode(char).length;
    if (chunk !== '' && bytes + charBytes > (chunks.length === 0 ? firstBytes : full)) {
      chunks.push(chunk);
      chunk = '';
      bytes = 0;
    }
    chunk += char;
    bytes += charBytes;
  }
  if (chunk !== '') chunks.push(chunk);
  return chunks;
}

// A `\xNN` regex range trips Biome's control-character lint, so ASCII-ness is a byte scan.
function isPureAscii(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    if (value.charCodeAt(index) > 0x7f) return false;
  }
  return true;
}

/**
 * `Name: value` folded to <= 78 chars per line with CRLF + single space continuations. The value
 * is copied through, never re-spaced: unfolding restores exactly one space per fold point, so a
 * subject that legitimately holds a run of spaces survives the round trip. A token longer than a
 * line (one very long URL) stays over-long rather than being broken, and the fold comes after it:
 * stopping there sent the whole rest of the header as one line.
 */
export function foldHeaderLine(name: string, value: string): string {
  const whole = `${name}: ${value}`;
  const lines: string[] = [];
  // Offsets into the one string, each line sliced out once: cutting the rest off again per line
  // was quadratic in a value the app's own user may have written.
  let start = 0;
  // The space after the colon is not a fold point, and neither is a continuation's own leading
  // space: folding there would emit a line holding nothing but the field name.
  let earliest = name.length + 1;
  const limit = value.includes(ENCODED_WORD_PREFIX) ? MAX_ENCODED_LINE : MAX_FOLD_LINE;
  while (whole.length - start > limit) {
    const before = whole.lastIndexOf(' ', start + limit);
    const at = before > earliest ? before : whole.indexOf(' ', start + limit + 1);
    if (at === -1) break;
    lines.push(whole.slice(start, at));
    // The space folded at is the one the continuation opens with.
    start = at;
    earliest = at;
  }
  lines.push(whole.slice(start));
  return lines.join(CRLF);
}

/** RFC 2045 quoted-printable, CRLF line endings, soft breaks at 76 chars. */
export function quotedPrintable(text: string): string {
  // Collapse any line-ending style down to `\n` first, then re-expand to `\r\n` — the only
  // way to guarantee a bare `\n` becomes `\r\n` without ever doubling an existing `\r\n`.
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n').map(encodeQpLine).join(CRLF);
}

function encodeQpLine(line: string): string {
  const tokens = [...new TextEncoder().encode(line)].map((byte) =>
    isQpLiteral(byte) ? String.fromCharCode(byte) : qpEscape(byte),
  );
  protectTrailingWhitespace(tokens);
  return wrapQpTokens(tokens);
}

function isQpLiteral(byte: number): boolean {
  if (byte === 0x09 || byte === 0x20) return true; // tab, space — protected below if trailing
  return byte >= 33 && byte <= 126 && byte !== 0x3d; // printable ASCII, '=' excluded
}

function qpEscape(byte: number): string {
  return `=${byte.toString(16).toUpperCase().padStart(2, '0')}`;
}

/** A trailing run of literal space/tab risks silent loss in transit; escape all of it. */
function protectTrailingWhitespace(tokens: string[]): void {
  for (let index = tokens.length - 1; index >= 0; index -= 1) {
    const token = tokens[index];
    if (token !== ' ' && token !== '\t') break;
    tokens[index] = qpEscape(token.charCodeAt(0));
  }
}

/** Greedily packs tokens (never split) into <= 76-char lines, reserving one column for `=`. */
function wrapQpTokens(tokens: string[]): string {
  const lines: string[] = [];
  let line = '';
  for (const token of tokens) {
    if (line.length + token.length > MAX_QP_LINE - 1) {
      lines.push(`${line}=`);
      line = '';
    }
    line += token;
  }
  lines.push(line);
  return lines.join(CRLF);
}

/** `Tue, 09 Aug 2026 12:34:56 +0000` — always UTC, and the zone is stated, never ambient. */
export function rfc5322Date(at: Date): string {
  const zoned = toZoned(instant(at), UTC);
  // weekday is ISO 1-7 and month is 1-12 by ZonedDateTime's own contract, so these never miss;
  // the fallback exists only to satisfy noUncheckedIndexedAccess.
  const weekday = WEEKDAY_NAMES[zoned.weekday - 1] ?? 'Mon';
  const month = MONTH_NAMES[zoned.month - 1] ?? 'Jan';
  const date = `${pad2(zoned.day)} ${month} ${zoned.year}`;
  const time = `${pad2(zoned.hour)}:${pad2(zoned.minute)}:${pad2(zoned.second)}`;
  return `${weekday}, ${date} ${time} +0000`;
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}
