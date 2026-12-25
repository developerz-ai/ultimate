// Single responsibility: the member invite — a mailed, single-use credential bound to ONE tenant
// that moves the account it was mailed to into that tenant. The tenant is half the store key, so a
// token minted for X has no row under Y to match: cross-tenant redemption is a miss in the store,
// not a check a caller can forget. Who may invite, seat limits and the roles offered are the app's.

import { type Ctx, logger, parentContext, tryUseContext } from '@ultimat3/core';
import type { AuthUser, UserPatch } from './adapter';
import type { Auth } from './auth';
import { normaliseEmail } from './email';
import { AuthError, authForbidden, authWriteFailed } from './errors';
import { putMark, takeMark } from './member-invite-marks';
import { assertNotHeld } from './oauth-link-rules';
import { removeFromOrg } from './org-removal';
import { changePrivileges, type UpdatePrivilegesResult, updatePrivileges } from './privileges';
import type { IssuedSession } from './session';
import { endUserSessions } from './session-events';
import { unverifiedWithWayIn } from './unverified-account';
import {
  defineVerificationPurpose,
  type IssuedVerification,
  type MailSender,
  type VerificationRuntime,
  verificationHeld,
} from './verify';

export interface DefineMemberInviteInput {
  /** The verification purpose it registers. Unique, process-wide. Default `'member-invite'`. */
  readonly name?: string | undefined;
  /** The i18n catalog key of the invite mail. */
  readonly template: string;
  /** Required: how long an unredeemed invite stays a door is the app's call, stated once. */
  readonly ttlMs: number;
}

export interface InviteMemberInput {
  readonly orgId: string;
  readonly email: string;
  readonly locale: string;
  /** Builds the URL that carries the token. It must carry `orgId` too: accept needs both. */
  readonly link?: ((token: string) => string) | undefined;
  readonly data?: Readonly<Record<string, unknown>> | undefined;
}

export interface AcceptInviteInput {
  readonly orgId: string;
  readonly token: string;
  /** The signed-in account redeeming it. Only the account at the invited address can. */
  readonly userId: string;
  /** What the app's wrapper decided this invite grants. Replaces the account's roles; default none. */
  readonly roles?: readonly string[] | undefined;
  /**
   * The caller's own session, rotated because membership is a privilege change: set the `cookie` this
   * answers, so never hand a job one. In a request, an account that never verified its address and can
   * already be signed in to joins only with it, or where the ambient actor is that account.
   */
  readonly session?: IssuedSession['session'] | undefined;
}

export interface RevokeInviteInput {
  readonly orgId: string;
  readonly email: string;
  /** Logged as `auth.revocation` before the first write, like every revocation. */
  readonly reason: string;
}

export interface RevokedInvite {
  /** `true` when the address had already joined this tenant and has now been removed from it. */
  readonly memberRemoved: boolean;
  readonly sessionsRevoked: number;
}

export interface MemberInviteFlow {
  readonly purpose: string;
  /** Mint and mail the link. Re-inviting the address (a resend) supersedes the earlier link. */
  invite(auth: Auth, mail: MailSender, input: InviteMemberInput): Promise<IssuedVerification>;
  accept(auth: Auth, input: AcceptInviteInput): Promise<UpdatePrivilegesResult>;
  /** Withdraw the link and, when it was accepted, the membership and every session it held. */
  revoke(auth: Auth, input: RevokeInviteInput): Promise<RevokedInvite>;
}

/** JSON, not a separator: an org id is the app's string, and no character is safe to assume out. */
const storeKey = (orgId: string, email: string): string =>
  JSON.stringify([orgId, normaliseEmail(email)]);

const tenantOf = (orgId: string): string => {
  if (orgId.trim() !== '') return orgId;
  throw authForbidden('member invite', 'it names no tenant, so accepting it would join nothing');
};

const memberElsewhere = (): AuthError =>
  authForbidden(
    'member invite',
    'the account is a member of another tenant; membership is one tenant per account',
  );

/**
 * Before the consume, so the link is still good once the person has signed in. Unless it is `spent`:
 * an adapter whose `takeVerification` redeemed a row its `findVerification` had not found.
 */
const inviteNeedsSession = (spent: boolean): AuthError =>
  new AuthError({
    code: 'X_UNAUTHENTICATED',
    cause:
      'the account at the invited address never verified it and can already be signed in to, so an invite joins it only for somebody signed in to that account',
    fix: `memberInvite.accept(auth, { orgId, token, userId, session })   // the session of the person once signed in to that account, by password or after a password reset; an app that registers the account on its invite page signs it in first. ${spent ? "The link is spent: the adapter's findVerification has to read the rows its takeVerification redeems. Invite again" : 'The link is not spent'}`,
    callerFix: `Sign in to the account at this address, or reset its password and then sign in, and ${spent ? 'ask for a new invite.' : 'open the invite link again. The link is still valid.'}`,
  });

/** Whether the request in flight is authenticated as `user`: a bearer token's says so with no session. */
const askedBy = (user: AuthUser): boolean => {
  const actor = tryUseContext()?.actor;
  return actor?.kind === 'user' && actor.id === user.id;
};

/**
 * Whether an HTTP request is behind this call: the ambient context's own, or one it was derived
 * inside. `requestHeaders` is the field only the pipeline sets, and what `@ultimat3/http`'s own
 * `hasRequest()` asks for; a job, a task's job among them, runs in a context without it. Read
 * structurally: http is this package's own tier. `member-invite-surfaces.test.ts` (`@ultimat3/cli`)
 * runs the real pipeline and the real worker through it.
 */
const inRequest = (): boolean => {
  for (let ctx: Ctx | undefined = tryUseContext(); ctx !== undefined; ctx = parentContext(ctx)) {
    if (Reflect.get(ctx, 'requestHeaders') !== undefined) return true;
  }
  return false;
};

/**
 * Refused in every request. Outside one — a job, a task, a seed, a script, a test's setup — no
 * visitor is asking, and an app's own code that joined such an account yesterday is told, not
 * stopped, until `next`.
 */
async function assertNoOtherWayIn(auth: Auth, user: AuthUser, spent: boolean): Promise<void> {
  if (!(await unverifiedWithWayIn(auth, user))) return;
  const refusal = inviteNeedsSession(spent);
  if (inRequest()) throw refusal;
  // Not the refusal's own fix: a session handed to a job is rotated there, where nobody can set the
  // new cookie, so the person would be signed out.
  logger.warn('auth.member_invite.accepted_without_session', {
    userId: user.id,
    cause: refusal.cause,
    fix: 'withChildContext({ actor: userActor({ id: userId }) }, () => memberInvite.accept(auth, { orgId, token, userId }))   // in a job: as the person who accepted, the actor of the request that queued it; or accept in that request, with its session',
  });
}

/**
 * The sender accept's runtime carries: `consumeVerification` reads the store and the clock and
 * never the sender, so there is nothing for this one to do — and nothing for it to throw either.
 */
const consumeOnly: MailSender = { send: async () => {} };

/** Declare the flow once, at module scope. Registers its verification purpose. */
export function defineMemberInvite(input: DefineMemberInviteInput): MemberInviteFlow {
  // The key is already normalised by `storeKey`; the purpose's own normalisation must not refold it.
  const purpose = defineVerificationPurpose({
    name: input.name ?? 'member-invite',
    template: input.template,
    ttlMs: input.ttlMs,
    identifier: (raw) => raw,
    recipient: 'explicit',
  });
  const runtime = (auth: Auth, mail: MailSender): VerificationRuntime => ({
    store: auth.adapter,
    clock: auth.clock,
    mail,
  });

  return {
    purpose: purpose.name,

    async invite(auth, mail, invite) {
      const orgId = tenantOf(invite.orgId);
      const to = normaliseEmail(invite.email);
      return purpose.issue(runtime(auth, mail), {
        identifier: storeKey(orgId, to),
        // The store key is not an address; the mail goes to the address it was built from.
        to,
        locale: invite.locale,
        link: invite.link,
        data: invite.data,
      });
    },

    async accept(auth, accept) {
      const { token } = accept;
      const store = runtime(auth, consumeOnly);
      const consume = (identifier: string) => purpose.consume(store, { identifier, token });
      // The refusal a bad token gets, word for word, asked of the verification door itself under a
      // key no invite can have (`storeKey` only ever writes strings): one factory, so a renamed
      // purpose cannot make an unknown account read differently from a wrong link.
      const noInvite = JSON.stringify([accept.orgId, null]);
      const refuse = async (): Promise<never> => {
        await consume(noInvite);
        // Reached only by a store that answered a row for a key nothing wrote: it broke the seam.
        throw authWriteFailed('takeVerification', 'x_verifications');
      };
      const found = await auth.adapter.findUserById(accept.userId);
      const user = found?.disabledAt === null ? found : null;
      // Keyed on THIS account's address: a link forwarded to another account finds no row.
      const key = user === null ? noInvite : storeKey(accept.orgId, user.email);
      const held = await verificationHeld(store, { purpose: purpose.name, identifier: key, token });
      // Which accounts exist, and which are disabled, is not this caller's to learn.
      if (user === null) return await refuse();
      // Nor is anything below it, without the link: a token the store does not hold is consumed
      // here, which refuses it in the words every bad link gets. Consumed and not just refused, so
      // an adapter whose own `takeVerification` knows more than the read it inherited still joins.
      if (held === false) await consume(key);
      // Checked BEFORE a held link is spent, so the refusal leaves it live for after the move.
      if (user.orgId !== null && user.orgId !== accept.orgId) throw memberElsewhere();
      // The link proves the inbox; only a session proves the account is the reader's. An issuer the
      // app never proved may have made the one at this address, and still signs in to it.
      if (accept.session?.userId !== user.id) {
        await assertNotHeld(auth, user);
        // Nor may a password somebody set there, or any other way in, gain what this invite grants.
        if (user.orgId !== accept.orgId && !askedBy(user)) {
          await assertNoOtherWayIn(auth, user, held === false);
        }
      }
      if (held !== false) await consume(key);
      // Already a member of this org: the link is spent and nothing was granted, so there is
      // nothing for a revoke to take back — no `joined` mark, which is what keeps a founder who
      // redeems an invite to their own org out of revoke's reach.
      if (user.orgId === accept.orgId) return updatePrivileges(auth, user.id, {}, accept.session);
      // Marked BEFORE the grant and checked AFTER it; revoke marks before it reads. Whichever of
      // the two lands second sees the other's mark, so a revoke racing this accept always wins.
      await putMark(auth.adapter, auth.clock, purpose.name, 'joined', key);
      const joined = await changePrivileges(auth, user.id, joinPatch(user, accept, auth), {
        session: accept.session,
        from: { orgId: null },
      });
      if (joined === null) {
        // In an org since the read above: another invite accepted, a sign-in that named one. In THIS org
        // the mark stays: a second link to it leaves the same one, and a revoke must find that.
        const now = await auth.adapter.findUserById(user.id);
        if (now?.orgId !== accept.orgId) await takeMark(auth.adapter, purpose.name, 'joined', key);
        if (now === null || now.orgId === null) throw authWriteFailed('updateUser', 'x_users');
        if (now.orgId !== accept.orgId) throw memberElsewhere();
        return updatePrivileges(auth, user.id, {}, accept.session);
      }
      if (await takeMark(auth.adapter, purpose.name, 'revoked', key)) {
        await takeMark(auth.adapter, purpose.name, 'joined', key);
        // As if the revoke had landed after: out of the org, every session ended, link refused.
        await removeMember(auth, user.id, accept.orgId);
        return await refuse();
      }
      return joined;
    },

    async revoke(auth, revoke) {
      logger.warn('auth.revocation', {
        operation: 'revokeMemberInvite',
        scope: revoke.orgId,
        reason: revoke.reason,
      });
      const key = storeKey(revoke.orgId, revoke.email);
      // Over the invite's own row: a pending link dies, and an accept in flight finds the mark.
      await putMark(auth.adapter, auth.clock, purpose.name, 'revoked', key);
      // Only what an invite granted is taken back: no `joined` mark, no removal — a member who
      // arrived any other way (the org's founder, a seeded admin) is the app's to remove.
      if (!(await takeMark(auth.adapter, purpose.name, 'joined', key))) {
        return { memberRemoved: false, sessionsRevoked: 0 };
      }
      const user = await auth.adapter.findUserByEmail(normaliseEmail(revoke.email));
      if (user === null) return { memberRemoved: false, sessionsRevoked: 0 };
      return await removeMember(auth, user.id, revoke.orgId);
    },
  };
}

/**
 * Out of the org, with nothing kept that was held in it: a role, a permission and a scope are held in
 * a tenant, and so is an api key of theirs. Whoever is in another org by now keeps what they have there.
 */
async function removeMember(auth: Auth, userId: string, orgId: string): Promise<RevokedInvite> {
  if (!(await removeFromOrg(auth, userId, orgId))) {
    return { memberRemoved: false, sessionsRevoked: 0 };
  }
  return {
    memberRemoved: true,
    sessionsRevoked: await endUserSessions(auth.adapter, userId, null),
  };
}

/** For an account in no org: `accept` has answered for every other one before it gets here. */
const joinPatch = (user: AuthUser, accept: AcceptInviteInput, auth: Auth): UserPatch => ({
  orgId: accept.orgId,
  roles: [...(accept.roles ?? [])],
  permissions: [],
  scopes: [],
  // Redeeming a link mailed to the address is proof of the inbox.
  emailVerifiedAt: user.emailVerifiedAt ?? auth.clock.now(),
});
