// Single responsibility: which app a message on a SHARED bus belongs to — the scoped subject every
// framework subject goes out on, and the mark a bare (legacy) copy carries. It stops accidental
// crosstalk between apps on one NATS account; it is NOT an authorization boundary: a client holding
// the shared credentials may publish or subscribe to any app's subjects (README, "Isolation").

// Until 2026-12 `x.change.<table>.<orgId>` named no app, every sync node subscribed to `x.change.>`,
// and two apps on one NATS account received each other's rows. Presence keys are scoped by the
// same namespace (`nats-kv.ts`).

/** The reserved root: no unscoped framework subject starts with it, so no legacy wildcard hears it. */
export const APP_SUBJECT_ROOT = 'x.app';

/**
 * The header a LEGACY (unscoped) copy carries during the compatibility window: the publisher's
 * namespace. A scoped subscriber drops every legacy message that has it — the scoped copy of that
 * message already reached whoever it was for — and keeps only one from a node that predates the
 * namespace, which cannot say whose it is.
 */
export const BUS_APP_HEADER = 'X-Ultimate-App';

/**
 * The same namespace, in the bare copy's PAYLOAD. A header is not enough: a `connect` client
 * written against 32.0's port, `publish(subject, payload)`, type-checks and drops the headers, and
 * every subscriber then delivered both copies. Every framework payload is a JSON object or array,
 * and every 32.0 receiver reads named keys and array strings only, so one more key — or one more
 * object element — reads exactly as the unmarked frame.
 */
export const BUS_APP_MARK = 'x-ultimate-app';

const MARK_KEY_JSON = JSON.stringify(BUS_APP_MARK);

function parsedJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * `payload` with the mark spliced in before its closing bracket, every other byte kept: a parse and
 * re-stringify would round an integer past 2^53, and the handover and resync frames are recognised
 * by their opening bytes. A payload that is neither object nor array is returned as it is: only the
 * header marks it.
 */
export function markedPayload(payload: string, namespace: string): string {
  const parsed = parsedJson(payload);
  if (typeof parsed !== 'object' || parsed === null) return payload;
  const body = payload.trimEnd();
  const mark = `{${MARK_KEY_JSON}:${JSON.stringify(namespace)}}`;
  if (Array.isArray(parsed)) {
    return `${body.slice(0, -1)}${parsed.length === 0 ? '' : ','}${mark}]`;
  }
  const empty = Object.keys(parsed).length === 0;
  return `${body.slice(0, -1)}${empty ? '' : ','}${mark.slice(1, -1)}}`;
}

/** Whether a bare payload says whose it is: a marked one was published scoped too. */
export function isMarkedPayload(payload: string): boolean {
  // Cheap to refuse before a parse: the bridge hears every bare message on the account.
  if (!payload.includes(MARK_KEY_JSON)) return false;
  const parsed = parsedJson(payload);
  const marked = (value: unknown): boolean =>
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    typeof Reflect.get(value, BUS_APP_MARK) === 'string';
  return Array.isArray(parsed) ? parsed.some(marked) : marked(parsed);
}

const TOKEN_SAFE = /^[A-Za-z0-9_-]$/;
const utf8 = new TextEncoder();

/**
 * A character's UTF-8 bytes. A lone surrogate has none — `TextEncoder` answers U+FFFD's, so
 * `a\uD800` and `a\uFFFD` were one namespace — so it is its code unit's three bytes (WTF-8),
 * which no well-formed UTF-8 sequence holds.
 */
function bytesOf(char: string): Iterable<number> {
  const unit = char.charCodeAt(0);
  if (char.length !== 1 || unit < 0xd800 || unit > 0xdfff) return utf8.encode(char);
  return [0xe0 | (unit >> 12), 0x80 | ((unit >> 6) & 0x3f), 0x80 | (unit & 0x3f)];
}

/**
 * An app name as ONE subject token and one KV key token, REVERSIBLY: each UTF-8 byte outside
 * `[A-Za-z0-9_-]` becomes `=XX` (upper-case hex), `=` itself included. A `.` would split the
 * token, `*`/`>` are wildcards, whitespace ends the subject. Until 2026-12 each became `_`, so
 * `shop.eu` and `shop_eu` were one namespace and heard each other's frames and presence. Empty is
 * `=`, which no non-empty name encodes to: every escape's `=` is followed by two hex digits.
 */
export function busNamespace(app: string): string {
  let token = '';
  for (const char of app) {
    if (TOKEN_SAFE.test(char)) {
      token += char;
      continue;
    }
    for (const byte of bytesOf(char)) {
      token += `=${byte.toString(16).toUpperCase().padStart(2, '0')}`;
    }
  }
  return token === '' ? '=' : token;
}

/** `x.app.<namespace>.<subject>` — the subject as the wire carries it. */
export function scopedSubject(namespace: string, subject: string): string {
  return `${APP_SUBJECT_ROOT}.${namespace}.${subject}`;
}

/** Whether a subject is in the reserved `x.app.` tree, whichever app's: never a legacy one. */
export function isScopedSubject(subject: string): boolean {
  return subject === APP_SUBJECT_ROOT || subject.startsWith(`${APP_SUBJECT_ROOT}.`);
}

/** The subject the caller wrote, from the one the wire carried; a legacy subject passes as is. */
export function unscopedSubject(namespace: string, subject: string): string {
  const prefix = `${APP_SUBJECT_ROOT}.${namespace}.`;
  return subject.startsWith(prefix) ? subject.slice(prefix.length) : subject;
}
