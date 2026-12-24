// Single responsibility: the one text rule for a name a person gives a credential — a passkey's
// label, an API key's name — so a list of several can be told apart. Both adapters and every writer
// read it here, or memory would keep a string Postgres cannot store.

import { AuthError } from './errors';

// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it finds.
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
/** A surrogate half with no partner: memory would keep it, Postgres' UTF-8 `text` cannot. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** Counted by code point and stopped at the first one past the limit: no array of a huge input. */
const longerThan = (text: string, max: number): boolean => {
  let length = 0;
  for (const _character of text) {
    length += 1;
    if (length > max) return true;
  }
  return false;
};

/**
 * The name as stored: trimmed, `null` for none. Judged AFTER the trim: blank, longer than `max`
 * characters, holding a control character (a newline in a list row, an escape in a log line) or a
 * lone surrogate (text no adapter can store as written) throws what `refuse` makes of the reason.
 */
export function displayName(
  name: string | null | undefined,
  max: number,
  refuse: (reason: string) => AuthError,
): string | null {
  if (name === undefined || name === null) return null;
  const trimmed = name.trim();
  if (trimmed === '') throw refuse('blank');
  if (longerThan(trimmed, max)) throw refuse('too long');
  if (CONTROL.test(trimmed)) throw refuse('holding a control character');
  if (LONE_SURROGATE.test(trimmed)) throw refuse('not well-formed text');
  return trimmed;
}

/** Longest name an API key can have, in characters: an input schema's `max` for a form that asks. */
export const API_KEY_NAME_MAX = 100;

const apiKeyNameInvalid = (reason: string): AuthError =>
  new AuthError({
    code: 'X_CONFIG_INVALID',
    cause: `the api key name is ${reason}: a name is 1-${API_KEY_NAME_MAX} characters after trimming, with no control character or lone surrogate`,
    fix: "issueApiKey({ env, scopes, name: 'CI deploys' })   // or no name at all; bound a form's input with API_KEY_NAME_MAX",
    callerFix: `name the key in 1 to ${API_KEY_NAME_MAX} characters`,
    meta: { option: 'name', reason },
  });

/** An API key's name as every writer stores it: `issueApiKey` and both adapters' `putApiKey`. */
export const apiKeyName = (name: string | null | undefined): string | null =>
  displayName(name, API_KEY_NAME_MAX, apiKeyNameInvalid);
