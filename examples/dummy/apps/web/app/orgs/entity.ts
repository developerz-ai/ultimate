/**
 * The orgs feature's view schemas: what an org, a membership and a billing receipt look like on
 * the wire. Money crosses the wire as minor units plus a currency — never as a formatted string,
 * because a client that receives "€18,00" cannot do arithmetic with it.
 *
 * `t` comes from @ultimat3/schema here, not from a primitive package: this file declares no
 * primitive, so schema *is* its one import. Every primitive package re-exports the same object.
 */

import {
  BILLING_CURRENCIES,
  MEMBER_ROLES,
  type MemberRole,
  PLAN_CODES,
  SUPPORTED_LOCALES,
  SUPPORTED_ZONES,
  THEMES,
} from '@postly/domain';
import { type Infer, t } from '@ultimat3/schema';

export const OrgView = t.object({
  id: t.uuid,
  slug: t.string,
  name: t.string,
  planCode: t.enumerated(...PLAN_CODES),
  billingCurrency: t.enumerated(...BILLING_CURRENCIES),
  seats: t.number.int().min(1),
  seatsUsed: t.number.int().min(0),
});

export type OrgView = Infer<typeof OrgView>;

export const MemberView = t.object({
  id: t.uuid,
  orgId: t.uuid,
  email: t.email,
  name: t.string,
  role: t.enumerated(...MEMBER_ROLES),
  tz: t.enumerated(...SUPPORTED_ZONES),
  locale: t.enumerated(...SUPPORTED_LOCALES),
  theme: t.enumerated(...THEMES),
  digestOptIn: t.boolean,
});

export type MemberView = Infer<typeof MemberView>;

/**
 * A member with the account that holds their seat: `null` until an invite is accepted, and after
 * somebody left. Beside the view and never in it: the view is every mail's input and what a job's
 * finished step remembers, so a field it gained would refuse what the last release wrote.
 */
export interface SeatedMember extends MemberView {
  readonly userId: string | null;
}

/** The invited member, whose org it is, and the single-use link `invite-token.ts` minted. */
export const InviteMail = MemberView.extend({ org: t.string, link: t.string });
export type InviteMail = Infer<typeof InviteMail>;

/** One row of the roster: a person, and whether they have accepted yet. */
export interface RosterEntry {
  readonly id: string;
  readonly orgId: string;
  readonly name: string;
  readonly email: string;
  readonly role: MemberRole;
  readonly joined: boolean;
}

/** Who opened an invite: decides what its page can offer them. */
export type InviteStanding =
  | { readonly state: 'anonymous' }
  /** Signed in, with a seat nowhere: the one who can accept. */
  | { readonly state: 'ready'; readonly email: string }
  | { readonly state: 'member'; readonly org: string }
  /** An account has one org, and this one's is another. */
  | { readonly state: 'elsewhere'; readonly org: string };

/**
 * What the org is charged today, what it will pay monthly, and what was credited back.
 *
 * `t.money` and never a local `t.object({ minor, currency })`: money has ONE declaration in
 * `@ultimat3/schema` and a restatement is a second shape to keep in step — this file carried one
 * (`MoneyView`, with `currency` narrowed to `BILLING_CURRENCIES`) and it disagreed with the
 * `Money` every function in `@postly/core` returns, so three fields of this receipt did not
 * typecheck against the value the service puts in them. The currency is still checked, at the one
 * boundary that can: `assertBillingCurrency` in `@postly/domain`.
 */
export const UpgradeReceipt = t.object({
  org: OrgView,
  charge: t.money,
  credit: t.money,
  nextPeriod: t.money,
});

export type UpgradeReceipt = Infer<typeof UpgradeReceipt>;

/** A member's current avatar, `null` until they upload one. */
export const AvatarView = t.object({ url: t.nullable(t.string) });

export type AvatarView = Infer<typeof AvatarView>;

export const InviteInput = t.object({
  email: t.email,
  role: t.enumerated(...MEMBER_ROLES).default('author'),
  /** New members inherit the inviter's preferences until they change them in settings. */
  tz: t.enumerated(...SUPPORTED_ZONES).optional(),
  locale: t.enumerated(...SUPPORTED_LOCALES).optional(),
});

export type InviteInput = Infer<typeof InviteInput>;
