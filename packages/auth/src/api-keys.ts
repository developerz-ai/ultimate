// Single responsibility: machine credentials. This is how an agent — an MCP client driving a
// generated Ultimate app — authenticates: it presents a key, the key resolves to an `agentActor`
// carrying exactly the key's scopes, and it goes through the same policy evaluation a human does.
//
// The plaintext is shown once; only its SHA-256 is ever stored, and lookup happens by the
// non-secret id so the secret never appears in a query, an index or a log.

import { type Clock, randomHex, systemClock, timingSafeEqual } from '@ultimat3/core';
import { withPrimaryReads } from '@ultimat3/db';
import type { ApiKeyListing, ApiKeyStore, AuthApiKeyRecord, AuthUser, UserStore } from './adapter';
import { apiKeyName } from './display-name';
import { AuthError, apiKeyEnvInvalid, apiKeyInvalid, apiKeyScopeWildcard } from './errors';
import { refuseHeldActor } from './mfa-enrolment';
import type { PolicyActor } from './policy-bridge';
import { actorFromApiKey, isWildcardScope } from './policy-bridge';
import { randomToken, sha256Hex } from './tokens';

export const API_KEY_NAMESPACE = 'ult';

/**
 * `lastUsedAt` is a dashboard's "last used", not an audit trail: a verify writes it at most once
 * per minute, so N requests a second on one key are N reads, not N row-locked UPDATEs. The same
 * trade sessions make with `idleSlideMs`.
 */
export const API_KEY_TOUCH_MS = 60_000;

/** `ult_<env>_<id>_<secret>` — the first three segments are the displayable prefix. */
export const API_KEY_PREFIX_SEGMENTS = 3;

export interface ParsedApiKey {
  readonly env: string;
  readonly id: string;
  readonly prefix: string;
  readonly secret: string;
}

export function apiKeyPrefix(env: string, id: string): string {
  return `${API_KEY_NAMESPACE}_${env}_${id}`;
}

/**
 * Split on `_` with a limit: the secret is base64url and may itself contain `_`, so the tail
 * is rejoined rather than assumed to be a single segment.
 */
export function parseApiKey(plaintext: string): ParsedApiKey | null {
  const parts = plaintext.split('_');
  if (parts.length <= API_KEY_PREFIX_SEGMENTS) return null;
  const [namespace, env, id] = parts;
  if (namespace !== API_KEY_NAMESPACE || env === undefined || id === undefined) return null;
  if (env.length === 0 || id.length === 0) return null;
  const secret = parts.slice(API_KEY_PREFIX_SEGMENTS).join('_');
  if (secret.length === 0) return null;
  return { env, id, prefix: apiKeyPrefix(env, id), secret };
}

export interface IssueApiKeyInput {
  /** `dev` | `stage` | `prod` — visible in the token so a leaked key is triageable at a glance. */
  readonly env: string;
  readonly scopes: readonly string[];
  readonly userId?: string | null | undefined;
  readonly orgId?: string | null | undefined;
  readonly expiresAt?: Date | null | undefined;
  /** What a person calls it, 1 to `API_KEY_NAME_MAX` characters. A label: no part of the token. */
  readonly name?: string | null | undefined;
  readonly clock?: Clock | undefined;
}

export interface IssuedApiKey {
  /** Shown once. Nothing in `record` can reproduce it. */
  readonly plaintext: string;
  readonly record: AuthApiKeyRecord;
}

/** What `parseApiKey` can split back out: no `_`, and nothing a log would render two ways. */
const API_KEY_ENV = /^[a-z0-9-]+$/;

/**
 * An expiry that is not an instant. `X_CONFIG_INVALID`, borrowed as `createSession`'s
 * `inheritedInstantInvalid` borrows it: `now >= NaN` is false, so the memory store kept the key
 * forever, and Postgres answered a raw `invalid input syntax` instead of a coded refusal.
 */
const expiresAtInvalid = (): AuthError =>
  new AuthError({
    code: 'X_CONFIG_INVALID',
    cause:
      'issueApiKey({ expiresAt }) is an Invalid Date, and stored as an expiry it would never pass, because every comparison against NaN is false',
    fix: "issueApiKey({ env, scopes, expiresAt: new Date('2027-01-01T00:00:00Z') })   // a parseable instant, or omit expiresAt for a key that lives until revoked",
    meta: { field: 'expiresAt' },
  });

/** Refused (`X_FORBIDDEN`) in a request of somebody `mfa.requiredFor` holds back: a key asks for no code. */
export function issueApiKey(input: IssueApiKeyInput): IssuedApiKey {
  refuseHeldActor();
  if (!API_KEY_ENV.test(input.env)) throw apiKeyEnvInvalid(input.env);
  const expiresAt = input.expiresAt ?? null;
  if (expiresAt !== null && !Number.isFinite(expiresAt.getTime())) throw expiresAtInvalid();
  const wildcard = input.scopes.find(isWildcardScope);
  if (wildcard !== undefined) throw apiKeyScopeWildcard(wildcard);
  const name = apiKeyName(input.name);
  const clock = input.clock ?? systemClock;
  // Hex, not base64url: the id sits between two `_` delimiters and must not contain one.
  const id = randomHex(8);
  const secret = randomToken(32);
  const plaintext = `${apiKeyPrefix(input.env, id)}_${secret}`;
  return {
    plaintext,
    record: {
      id,
      prefix: apiKeyPrefix(input.env, id),
      keyHash: sha256Hex(secret),
      userId: input.userId ?? null,
      orgId: input.orgId ?? null,
      scopes: [...input.scopes],
      lastUsedAt: null,
      expiresAt,
      revokedAt: null,
      createdAt: clock.now(),
      ...(name === null ? {} : { name }),
    },
  };
}

/** What verification reads: the key, and the user row of whoever owns it. */
export type ApiKeyVerifyStore = ApiKeyStore & Pick<UserStore, 'findUserById'>;

export interface VerifiedApiKey {
  readonly record: AuthApiKeyRecord;
  /** The user the key was issued to, as the row reads NOW. `null` for a key no user owns. */
  readonly owner: AuthUser | null;
}

export interface VerifyApiKeyOptions {
  /**
   * Whether a key's owner is in the key's org, for an app that keeps membership in a table of its
   * own: `async (owner, orgId) => (await db.memberships.where({ userId: owner.id, orgId }).one()) !== null`.
   * Asked on every use of a key that names both, of the primary (`withPrimaryReads`), and only `true`
   * is a yes: rows, a row or a count refuse the key. Omitted, the row's one `orgId` decides, and an
   * owner in no org is not refused: that is also how such an app's rows read, and `removeFromOrg`
   * revokes the keys of a member it takes out. Where everybody's one org is on the row, say
   * `(owner, orgId) => owner.orgId === orgId`: an owner in none is then refused too.
   */
  readonly memberOf?: ((owner: AuthUser, orgId: string) => boolean | Promise<boolean>) | undefined;
}

const inOrgOfRow = (owner: AuthUser, orgId: string): boolean =>
  owner.orgId === null || owner.orgId === orgId;

/**
 * Every rejection — malformed, unknown, revoked, expired, wrong secret, an owner who is gone,
 * disabled or in another org — throws the same `X_API_KEY_INVALID`. A caller that can tell "revoked"
 * from "unknown" can enumerate ids.
 *
 * The owner is re-read on every verification, for the reason `authenticate` re-reads the user on
 * every request: a key is the owner's credential, so disabling the owner has to stop it on its
 * next use — not whenever somebody remembers to revoke it. The read happens only after the secret
 * matched, so an unauthenticated guess costs no second lookup.
 *
 * The key acts in ITS org, with the grants its owner holds NOW. So an owner who is no member of that
 * org any more is refused like a disabled one: what they hold elsewhere says nothing about here.
 */
export async function verifyApiKey(
  store: ApiKeyVerifyStore,
  plaintext: string,
  clock: Clock = systemClock,
  options: VerifyApiKeyOptions = {},
): Promise<VerifiedApiKey> {
  const parsed = typeof plaintext === 'string' ? parseApiKey(plaintext) : null;
  if (parsed === null) throw apiKeyInvalid();
  const record = await store.findApiKeyById(parsed.id);
  if (record === null) throw apiKeyInvalid();
  // The env label is part of what was issued: a `dev` key relabelled `ult_prod_…` is a forgery of
  // the triage signal, refused like any other bad key.
  if (parsed.prefix !== record.prefix) throw apiKeyInvalid();
  if (record.revokedAt !== null) throw apiKeyInvalid();
  const now = clock.now();
  if (record.expiresAt !== null && now.getTime() >= record.expiresAt.getTime()) {
    throw apiKeyInvalid();
  }
  if (!timingSafeEqual(sha256Hex(parsed.secret), record.keyHash)) throw apiKeyInvalid();
  const owner = record.userId === null ? null : await store.findUserById(record.userId);
  if (record.userId !== null && (owner === null || owner.disabledAt !== null)) {
    throw apiKeyInvalid();
  }
  if (owner !== null && record.orgId !== null) {
    const { orgId } = record;
    const { memberOf = inOrgOfRow } = options;
    if ((await withPrimaryReads(async () => await memberOf(owner, orgId))) !== true) {
      throw apiKeyInvalid();
    }
  }
  const last = record.lastUsedAt;
  if (last === null || now.getTime() - last.getTime() >= API_KEY_TOUCH_MS) {
    await store.touchApiKey(record.id, now);
  }
  return { record, owner };
}

export async function revokeApiKey(
  store: ApiKeyStore,
  id: string,
  clock: Clock = systemClock,
): Promise<boolean> {
  return await store.revokeApiKey(id, clock.now());
}

/**
 * What an owner may do, as far as this package can read it: the row's direct `permissions` and
 * `scopes`. ROLES are not here — expanding a role to permissions is `@ultimat3/policy`'s, which
 * this tier cannot import — so an app whose users hold roles passes `grantsOf` and expands them.
 */
export const directGrants = (owner: AuthUser): readonly string[] => [
  ...owner.permissions,
  ...owner.scopes,
];

export interface ApiKeyActorOptions {
  /**
   * The owner's effective grants, which a key's scopes are cut down to. Defaults to
   * `directGrants`. A role-based app passes its own expansion, e.g.
   * `(owner) => [...directGrants(owner), ...owner.roles.flatMap((role) => ROLE_GRANTS[role] ?? [])]`.
   *
   * `orgId` is the key's own org, `null` for a key of none. The key acts THERE, so an app whose people
   * are in several orgs answers with what the owner may do in that one: the row's `roles` do not say
   * which org they are held in, and an owner of one would write in the next.
   */
  readonly grantsOf?: ((owner: AuthUser, orgId?: string | null) => readonly string[]) | undefined;
}

/**
 * The agent actor for a verified key. Nothing is added: the key's scopes, minus any wildcard,
 * minus — for a key a user owns — whatever that user could not do themselves.
 */
export function apiKeyActor(
  verified: VerifiedApiKey,
  options: ApiKeyActorOptions = {},
): PolicyActor {
  const { record, owner } = verified;
  const { grantsOf = directGrants } = options;
  return actorFromApiKey(record, owner === null ? null : grantsOf(owner, record.orgId));
}

/** Safe to render in a dashboard or return from an MCP tool: no hash, no secret. */
export interface ApiKeySummary {
  readonly id: string;
  readonly prefix: string;
  /** `null` for a key nobody named. `describeApiKey` always says; a summary written by hand may not. */
  readonly name?: string | null;
  readonly scopes: readonly string[];
  readonly lastUsedAt: Date | null;
  readonly expiresAt: Date | null;
  readonly revokedAt: Date | null;
  readonly createdAt: Date;
}

/** Of a whole record or a listed one, which carries no hash: neither reaches the summary. */
export function describeApiKey(record: AuthApiKeyRecord | ApiKeyListing): ApiKeySummary {
  return {
    id: record.id,
    prefix: record.prefix,
    name: record.name ?? null,
    scopes: record.scopes,
    lastUsedAt: record.lastUsedAt,
    expiresAt: record.expiresAt,
    revokedAt: record.revokedAt,
    createdAt: record.createdAt,
  };
}
