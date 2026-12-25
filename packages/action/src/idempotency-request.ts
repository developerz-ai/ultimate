// What an idempotency record says of the request that made it, and whether another request is that one
// again. Two forms of it count: what the caller SENT, which a retry repeats to the letter, and the
// input as this build PARSED it, which two spellings of one request share. The parsed form alone
// called a saved write a different one as soon as a release added a field with a default.

import type { FingerprintMatch } from '@ultimat3/core';
import { compareFingerprint, keyedFingerprint, timingSafeEqual } from '@ultimat3/core';

/** The `purpose` the request fingerprint is keyed under — one derived key, for this use only. */
export const IDEMPOTENCY_FINGERPRINT_PURPOSE = 'action.idempotency.request';

export interface KeyedRequest {
  /** The input as it parsed. */
  readonly input: unknown;
  /** The input as it came. Absent for a caller of `withIdempotency` that names one form. */
  readonly sent?: { readonly value: unknown } | undefined;
}

/**
 * The tag of a record that holds both forms: `r1:<key id>:<sent><parsed>`, 96 bits each, 60
 * characters. A release before it reads no such tag, and answers what it cannot read by the record's
 * status: it replays, and logs `action.idempotency.fingerprint-unverifiable`.
 */
const BOTH = 'r1';
const FORM_CHARS = 24;

const formOf = (value: unknown): string => keyedFingerprint(value, IDEMPOTENCY_FINGERPRINT_PURPOSE);

/** Levels of a sent value that are printed: past them it holds itself, or no stack holds it. */
const SENT_DEPTH_MAX = 200;

/**
 * Whether what was sent can be printed, and no other value prints as it does. A `File`, a `URL` or an
 * app's own class has nothing enumerable, so two of them print alike whatever they hold; and a field
 * the schema drops may hold itself. Only the parsed input may speak for those.
 */
function printsApart(value: unknown, levels = SENT_DEPTH_MAX): boolean {
  if (typeof value === 'function' || typeof value === 'symbol') return false;
  if (typeof value !== 'object' || value === null || value instanceof Date) return true;
  if (levels === 0) return false;
  const within = (item: unknown): boolean => printsApart(item, levels - 1);
  if (Array.isArray(value)) return value.every(within);
  const proto: unknown = Object.getPrototypeOf(value);
  return (proto === null || proto === Object.prototype) && Object.values(value).every(within);
}

/** Whether the parse added to what was sent and changed nothing of it. Asked of one that `printsApart`. */
function onlyAdded(sent: unknown, parsed: unknown): boolean {
  if (typeof sent !== 'object' || sent === null || sent instanceof Date) {
    return Bun.deepEquals(sent, parsed);
  }
  if (typeof parsed !== 'object' || parsed === null) return false;
  if (Array.isArray(sent)) {
    return (
      Array.isArray(parsed) &&
      sent.length === parsed.length &&
      sent.every((item, at) => onlyAdded(item, parsed[at]))
    );
  }
  const kept = parsed as Record<string, unknown>;
  return Object.entries(sent).every(([field, value]) => onlyAdded(value, kept[field]));
}

/** The forms to compare: the parsed one, and the sent one where it is another and can be told apart. */
function formsOf({ input, sent }: KeyedRequest): { parsed: string; sent?: string } {
  const parsed = formOf(input);
  if (sent === undefined || !printsApart(sent.value)) return { parsed };
  const own = formOf(sent.value);
  return own === parsed ? { parsed } : { parsed, sent: own };
}

const macOf = (form: string): string => form.slice(form.lastIndexOf(':') + 1).slice(0, FORM_CHARS);
const keyIdOf = (form: string): string => form.split(':')[1] ?? '';

/**
 * What the record keeps. One form where the parse changed nothing, written as every release since v24
 * writes it, so that a pod of an older one still tells another payload under the key.
 */
export function requestFingerprint(request: KeyedRequest): string {
  const { parsed, sent } = formsOf(request);
  if (sent === undefined) return parsed;
  return `${BOTH}:${keyIdOf(parsed)}:${macOf(sent)}${macOf(parsed)}`;
}

/** Whether `request` is the one `stored` was made for, by either form. */
export function sameRequest(stored: string, request: KeyedRequest): FingerprintMatch {
  const { parsed, sent } = formsOf(request);
  if (stored.startsWith(`${BOTH}:`)) {
    const at = `${BOTH}:${keyIdOf(parsed)}:`;
    if (!stored.startsWith(at)) return 'unverifiable';
    const kept = stored.slice(at.length);
    const same =
      timingSafeEqual(kept.slice(0, FORM_CHARS), macOf(sent ?? parsed)) ||
      timingSafeEqual(kept.slice(FORM_CHARS), macOf(parsed));
    return same ? 'match' : 'mismatch';
  }
  const verdict = compareFingerprint(stored, request.input, IDEMPOTENCY_FINGERPRINT_PURPOSE);
  if (verdict !== 'mismatch' || sent === undefined) return verdict;
  // One form is a parsed one: what was sent now spells it, and is a retry only where a parse leaves
  // what is sent as it is. Where it does not, 1000 sent may be what another request's 10 was kept as.
  const spelled = timingSafeEqual(stored, sent);
  return spelled && onlyAdded(request.sent?.value, request.input) ? 'match' : 'mismatch';
}
