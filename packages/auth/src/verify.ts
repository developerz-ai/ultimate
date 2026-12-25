// Single responsibility: every flow where a link in an inbox is a credential — email verification
// and password reset built in, any other through `defineVerificationPurpose`, one code path.
// Tokens are single-use, expiring, stored hashed and compared in constant time. Mail leaves through an injected structural `MailSender` port: `@ultimat3/mail` is
// tier 4 and auth is tier 2, so the app wires mail's `send` in and auth imports nothing upward.

import type { Clock } from '@ultimat3/core';
import { renderCauseValue, renderFixLiteral, timingSafeEqual } from '@ultimat3/core';
import type { AuthVerification, VerificationStore } from './adapter';
import { normaliseEmail } from './email';
import { AuthError } from './errors';
import { assertFiniteAuthCount } from './policy-numbers';
import { randomToken, sha256Hex } from './tokens';
import {
  registerVerificationPurpose,
  type VerificationPurposeDef,
  verificationPurpose,
} from './verification-purposes';

/**
 * `locale` is required, not optional: an inferred locale is how a user gets a security email
 * in a language they cannot read. `@ultimat3/mail`'s `send` is the production binding.
 */
export interface MailSender {
  send(
    template: string,
    to: string,
    data: Readonly<Record<string, unknown>>,
    locale: string,
  ): Promise<void>;
}

/** The two purposes this package declares itself. Any other is `defineVerificationPurpose`'s. */
export const VERIFICATION_PURPOSES = ['email-verify', 'password-reset'] as const;

/**
 * Open since 30.0: any declared name. A `switch` over it needs a default arm. Undeclared at the
 * call is `X_VERIFICATION_PURPOSE_UNKNOWN`, never a silent default template.
 */
export type VerificationPurpose = string;

type BuiltinPurpose = (typeof VERIFICATION_PURPOSES)[number];

/** Catalog keys, not copy. The template body lives in the app's i18n catalog. */
export const VERIFICATION_TEMPLATES: Readonly<Record<BuiltinPurpose, string>> = {
  'email-verify': 'auth.email-verify',
  'password-reset': 'auth.password-reset',
};

/** Short by default: a reset link is a password, and a password that lives a day is a liability. */
export const DEFAULT_VERIFICATION_TTL_MS: Readonly<Record<BuiltinPurpose, number>> = {
  'email-verify': 24 * 60 * 60 * 1000,
  'password-reset': 60 * 60 * 1000,
};

export interface VerificationRuntime {
  readonly store: VerificationStore;
  readonly clock: Clock;
  readonly mail: MailSender;
}

export interface IssueVerificationInput {
  readonly purpose: VerificationPurpose;
  /** The email address. Also the store key — one live token per purpose per address. */
  readonly identifier: string;
  /** Only on a purpose declared `recipient: 'explicit'`; refused on any other. Never normalised. */
  readonly to?: string | undefined;
  readonly locale: string;
  readonly ttlMs?: number | undefined;
  /** Builds the URL that carries the token. Defaults to the token alone. */
  readonly link?: ((token: string) => string) | undefined;
  readonly data?: Readonly<Record<string, unknown>> | undefined;
}

export interface IssuedVerification {
  /** Returned so a test or a CLI can assert on it. Production only ever mails it. */
  readonly token: string;
  readonly expiresAt: Date;
}

export async function issueVerification(
  runtime: VerificationRuntime,
  input: IssueVerificationInput,
): Promise<IssuedVerification> {
  const purpose = verificationPurpose(input.purpose);
  const now = runtime.clock.now();
  const token = randomToken(32);
  // Screened HERE, above the write, not beside the `Date` it feeds. Unscreened this threw a bare
  // `RangeError` out of the package — `new Date(now + NaN)` is an Invalid Date and `toISOString()`
  // refuses one — on the line after `putVerification` had already resolved. The row survived the
  // failure with an expiry `consumeVerification` reads as `now >= NaN`, which is false for ever:
  // a reset link that never expires. And because the write upserts on `(purpose, identifier)`, it
  // had replaced whatever live token that address held on its way to failing.
  const ttl = assertFiniteAuthCount(
    'verification.ttlMs',
    input.ttlMs ?? purpose.ttlMs,
    'the stored expiry is an Invalid Date, `now >= NaN` is false, and the mailed link is a password that never expires',
    1,
  );
  const expiresAt = new Date(now.getTime() + ttl);
  // The FOURTH identity door, and the one that did not normalise: `register`, `login`,
  // `profileEmail` and `accountKey` all do. `putVerification` upserts on `(purpose, identifier)`
  // and `adapter.ts` promises that "issuing a new token invalidates the previous one" — a promise
  // that was per SPELLING, so N live reset tokens for one address could be held at once by varying
  // the case, and each one of them is a password. It is also the address the mail is sent to, so
  // the link goes to the inbox the account is keyed by rather than to whatever a form posted.
  const identifier = purpose.identifier(input.identifier);
  // Refused above the write, like the TTL: a blank recipient would leave a live row nobody can read.
  // `to` is a door only a purpose that declared `recipient: 'explicit'` opens: a reset or sign-in
  // link must reach the inbox the account is keyed by, even when an app spreads a request body in.
  const explicit = purpose.recipient === 'explicit';
  if (!explicit && input.to !== undefined) throw recipientRefused(purpose.name, 'undeclared');
  // `addressOf` asked ONCE: the inbox mailed and the address bound into the digest are one value,
  // so a mapping that answers differently between two calls cannot split them.
  const bound = explicit ? undefined : addressOfKey(purpose, identifier);
  const to = explicit ? (input.to ?? '') : (bound ?? identifier);
  if (to.trim() === '') throw recipientRefused(purpose.name, 'blank');
  await runtime.store.putVerification({
    id: randomToken(12),
    purpose: purpose.name,
    identifier,
    tokenHash: tokenDigest(token, bound, purpose.signIn === true),
    expiresAt,
    consumedAt: null,
    createdAt: now,
  });
  await runtime.mail.send(
    purpose.template,
    to,
    {
      ...(input.data ?? {}),
      link: input.link?.(token) ?? token,
      expiresAt: expiresAt.toISOString(),
    },
    input.locale,
  );
  return { token, expiresAt };
}

const recipientRefused = (purpose: string, why: 'blank' | 'undeclared'): AuthError =>
  new AuthError({
    code: 'X_CONFIG_INVALID',
    cause:
      why === 'blank'
        ? `the ${renderCauseValue(purpose)} purpose mails to an explicit \`to\`, and it is blank or absent, so the credential has nowhere to go`
        : `issueVerification({ to }) on the ${renderCauseValue(purpose)} purpose, which mails to the address it is keyed by; a \`to\` there could send the link to another inbox`,
    fix:
      why === 'blank'
        ? `await issueVerification(runtime, { purpose: ${renderFixLiteral(purpose, "'<purpose>'")}, identifier: key, to: 'ada@example.com', locale })   // name the address`
        : "defineVerificationPurpose({ name, template, ttlMs, recipient: 'explicit' })   // or drop `to`: the identifier is the address",
    meta: { option: 'verification.to' },
  });

/**
 * One error for "no such token", "already used", "expired" and "wrong token". Distinguishing
 * them tells an attacker which address has a live reset in flight.
 */
const verificationInvalid = (purpose: string): AuthError =>
  new AuthError({
    code: 'X_UNAUTHENTICATED',
    cause: `the ${purpose} token is unknown, already used, expired or does not match`,
    fix: `await issueVerification(runtime, { purpose: ${renderFixLiteral(purpose, "'<purpose>'")}, identifier: email, locale })   // a new link — ${purpose} tokens are single-use`,
  });

export interface ConsumeVerificationInput {
  readonly purpose: VerificationPurpose;
  readonly identifier: string;
  readonly token: string;
}

/**
 * The hash goes INTO the consume, it is not compared after one: the store consumes the row only
 * when the hash is the live row's, atomically, so a second redemption finds nothing even if it
 * races the first *and* a wrong guess leaves the row live. Comparing afterwards made an
 * unauthenticated POST with any token at all destroy the victim's emailed link — one request per
 * address for permanent password-reset denial.
 */
export async function consumeVerification(
  runtime: VerificationRuntime,
  input: ConsumeVerificationInput,
): Promise<AuthVerification> {
  return consumeWith(runtime, input);
}

/**
 * `consumeVerification` without the mailer: consuming sends nothing, so a caller with no mailer in
 * hand (`signInWithLink`) needs none. Internal, so the exported signature stays as it shipped.
 */
/** The prefix of a digest bound to an inbox (`addressOf`); a plain digest has none. */
const BOUND_DIGEST_TAG = 'addr1:';
/** The same, for a purpose whose link signs in: a link mailed for another job never redeems as a login. */
const SIGN_IN_DIGEST_TAG = 'addr1s:';

/**
 * The digest a record holds. A purpose with `addressOf` binds the inbox the link was mailed to into
 * it, so a record redeems only while `addressOf(key)` still names that inbox: a live link issued
 * before the purpose's mapping changed (or under `recipient: 'explicit'`, to another `to`) digests
 * differently and is refused, never read as proof of whatever address the new mapping names.
 */
/**
 * The address inside a key: the inbox mailed and the digest's binding, one string. A sign-in
 * purpose takes the spelling an account is looked up by (`normaliseEmail`), so a mixed-case answer
 * cannot mail one mailbox and sign in another account; any other purpose keeps `addressOf`'s answer
 * exactly, the mailbox it names, since nothing looks an account up by it.
 */
function addressOfKey(
  purpose: Pick<VerificationPurposeDef, 'addressOf' | 'signIn'>,
  key: string,
): string | undefined {
  if (purpose.addressOf === undefined) return undefined;
  const address = purpose.addressOf(key);
  return purpose.signIn === true ? normaliseEmail(address) : address;
}

function tokenDigest(token: string, bound: string | undefined, signIn: boolean): string {
  if (bound === undefined) return sha256Hex(token);
  // Tagged, so the formats never meet: a plain digest is 64 hex characters and can never equal a
  // bound one, and among address-bound digests a sign-in one never equals a non-sign-in one,
  // whichever way a purpose's `addressOf` or `signIn` was changed with links still live (a mailed
  // address already in its normal spelling would otherwise digest the same either way). Without
  // `addressOf` both modes are the plain digest: nothing is bound, and a sign-in purpose needs
  // `addressOf` only when its key is more than the address.
  const tag = signIn ? SIGN_IN_DIGEST_TAG : BOUND_DIGEST_TAG;
  return `${tag}${sha256Hex(`${token}\n${bound}`)}`;
}

/** A consumed record and, for a purpose with `addressOf`, the address its digest proved. */
export interface ConsumedVerification {
  readonly record: AuthVerification;
  /** The exact address the digest was checked against; a sign-in reads this, never `addressOf` again. */
  readonly address: string | undefined;
}

export async function consumeWith(
  runtime: Pick<VerificationRuntime, 'store' | 'clock'>,
  input: ConsumeVerificationInput,
): Promise<AuthVerification> {
  return (await consumeBound(runtime, input)).record;
}

/** `consumeWith`, answering the address it proved beside the record (`signInWithLink`). */
export async function consumeBound(
  runtime: Pick<VerificationRuntime, 'store' | 'clock'>,
  input: ConsumeVerificationInput,
): Promise<ConsumedVerification> {
  const { purpose, identifier, address, tokenHash } = soughtBy(input);
  const record = await runtime.store.takeVerification(purpose, identifier, tokenHash);
  if (record === null || !redeems(record, tokenHash, runtime.clock)) {
    throw verificationInvalid(input.purpose);
  }
  return { record, address };
}

/**
 * Whether `consumeVerification` would accept this token now, with nothing spent. `undefined`: the
 * store has no `findVerification`, so only consuming can tell. Internal, for a flow that refuses
 * for a reason of its own before the consume and may give it to the holder of the link alone.
 */
export async function verificationHeld(
  runtime: Pick<VerificationRuntime, 'store' | 'clock'>,
  input: ConsumeVerificationInput,
): Promise<boolean | undefined> {
  if (runtime.store.findVerification === undefined) return undefined;
  const { purpose, identifier, tokenHash } = soughtBy(input);
  const record = await runtime.store.findVerification(purpose, identifier, tokenHash);
  return record !== null && record.consumedAt === null && redeems(record, tokenHash, runtime.clock);
}

/** The row a token names, and what its digest is bound to. */
function soughtBy(input: ConsumeVerificationInput) {
  const purpose = verificationPurpose(input.purpose);
  // Normalised on the way OUT as well as in, or a link issued for `ada@x.test` is unredeemable by
  // a form that posted `Ada@X.test` — one door, one key.
  const identifier = purpose.identifier(input.identifier);
  // Asked once, and handed back: the account a sign-in looks up is the address this digest proved.
  const address = addressOfKey(purpose, identifier);
  const tokenHash = tokenDigest(input.token, address, purpose.signIn === true);
  return { purpose: purpose.name, identifier, address, tokenHash };
}

/**
 * The hash is compared again for the seam, not for the blessed adapters: `VerificationStore` is
 * implementable by an app, and one that ignores the third argument would otherwise redeem any
 * token. Constant-time because this package never compares a secret, or a digest of one, with `===`.
 */
const redeems = (record: AuthVerification, tokenHash: string, clock: Clock): boolean =>
  timingSafeEqual(tokenHash, record.tokenHash) &&
  clock.now().getTime() < record.expiresAt.getTime();

export interface DefineVerificationPurposeInput {
  /** The store key's first half and the name a consume must repeat. Unique, process-wide. */
  readonly name: string;
  /** The i18n catalog key of the mail: `'auth.member-invite'`. */
  readonly template: string;
  /** Required: how long a mailed credential lives is the app's call, stated once. */
  readonly ttlMs: number;
  /** The identifier's one normalisation. Defaults to `normaliseEmail`, the address door's. */
  readonly identifier?: ((raw: string) => string) | undefined;
  /**
   * `true`: this purpose's link signs its holder in (`signInWithLink`). Stated, never inferred:
   * an email-change or account-deletion link proves the same inbox but was mailed to do one job.
   */
  readonly signIn?: boolean | undefined;
  /**
   * `'explicit'`: the mail goes to the `to` each issue names, because the identifier is a store key
   * and not an address (a member invite's tenant + address). Required then, never normalised.
   * Absent: `issue` refuses a `to`, so a reset link cannot be redirected by a caller's input.
   */
  readonly recipient?: 'explicit' | undefined;
  /**
   * Where `identifier` keys more than the address — `` `${linkId}|${email}` ``, so a second link
   * never ends a live one — the address inside that key: the inbox the mail goes to and, with
   * `signIn`, the account `signInWithLink` signs in. One function for both, so a link proves the
   * inbox it reached. Not with `recipient: 'explicit'`. Absent, the key is the address.
   */
  readonly addressOf?: ((key: string) => string) | undefined;
}

export interface VerificationPurposeHandle {
  readonly name: string;
  issue(
    runtime: VerificationRuntime,
    input: Omit<IssueVerificationInput, 'purpose'>,
  ): Promise<IssuedVerification>;
  consume(
    runtime: VerificationRuntime,
    input: Omit<ConsumeVerificationInput, 'purpose'>,
  ): Promise<AuthVerification>;
}

/**
 * A single-use mailed credential under its own name — an invite, an email change, an account
 * deletion — on the one code path the two built-ins run: hashed at rest, consumed on a hash
 * match in one atomic step, compared in constant time. Call it at module scope, once.
 */
export function defineVerificationPurpose(
  input: DefineVerificationPurposeInput,
): VerificationPurposeHandle {
  const ttlMs = assertFiniteAuthCount(
    `verification.${input.name}.ttlMs`,
    input.ttlMs,
    'the stored expiry is an Invalid Date and the mailed link is a credential that never expires',
    1,
  );
  registerVerificationPurpose({
    name: input.name,
    template: input.template,
    ttlMs,
    identifier: input.identifier ?? normaliseEmail,
    signIn: input.signIn === true,
    ...(input.recipient === 'explicit' ? { recipient: 'explicit' as const } : {}),
    ...(input.addressOf === undefined ? {} : { addressOf: input.addressOf }),
  });
  const name = input.name;
  return {
    name,
    issue: (runtime, rest) => issueVerification(runtime, { ...rest, purpose: name }),
    consume: (runtime, rest) => consumeVerification(runtime, { ...rest, purpose: name }),
  };
}

/** The two built-ins, as instances: one code path for every purpose. */
export const emailVerification = defineVerificationPurpose({
  name: 'email-verify',
  template: VERIFICATION_TEMPLATES['email-verify'],
  ttlMs: DEFAULT_VERIFICATION_TTL_MS['email-verify'],
});

export const passwordReset = defineVerificationPurpose({
  name: 'password-reset',
  template: VERIFICATION_TEMPLATES['password-reset'],
  ttlMs: DEFAULT_VERIFICATION_TTL_MS['password-reset'],
});
