// Single responsibility: the world both `member-invite*.test.ts` suites run in — accounts, a flow
// under a purpose name of its own, a mailbox, and a token mailed through it. Test-only, off `index.ts`.

import { type Actor, ctxOf, type FrozenClock, frozenClock, runWithContext } from '@ultimat3/core';
import { type Auth, defineAuth } from './auth';
import { defineMemberInvite, type MemberInviteFlow } from './member-invite';
import { type MemoryAuthAdapter, memoryAuthAdapter } from './memory-adapter';
import { verificationPurposeNames } from './verification-purposes';
import type { MailSender } from './verify';

export const START = 1_700_000_000_000;
export const TTL = 60_000;

/**
 * Every flow needs its own purpose name: the registry is process-wide and refuses a repeat, and it
 * outlives this module — `--rerun-each` evaluates the file again over the same registry, so a
 * counter alone restarts at a name already taken. Skip any name the registry already holds.
 */
let flows = 0;
export const freshName = (prefix: string): string => {
  const taken = new Set(verificationPurposeNames());
  let name = `${prefix}-${++flows}`;
  while (taken.has(name)) name = `${prefix}-${++flows}`;
  return name;
};
export const flow = (): MemberInviteFlow =>
  defineMemberInvite({
    name: freshName('member-invite-test'),
    template: 'auth.member-invite',
    ttlMs: TTL,
  });

interface Sent {
  readonly to: string;
  readonly data: Readonly<Record<string, unknown>>;
}

export const mailbox = (): { mail: MailSender; sent: Sent[] } => {
  const sent: Sent[] = [];
  return {
    sent,
    mail: {
      async send(_template, to, data) {
        sent.push({ to, data });
      },
    },
  };
};

/**
 * `fn` inside an HTTP request, signed in to nobody unless an actor is named. `requestHeaders` is what
 * makes a context a request's; the pipeline's own runs in `@ultimat3/cli`'s
 * `member-invite-surfaces.test.ts`, which this package may not import.
 */
export const inRequest = <T>(fn: () => T, actor?: Actor): T =>
  runWithContext({ ...ctxOf({ actor }), requestHeaders: new Headers() }, fn);

export interface World {
  readonly auth: Auth;
  readonly adapter: MemoryAuthAdapter;
  readonly clock: FrozenClock;
}

export const world = async (users: readonly [string, string | null][] = []): Promise<World> => {
  const clock = frozenClock(START);
  const adapter = memoryAuthAdapter(clock);
  const auth = defineAuth({ adapter, clock });
  for (const [id, orgId] of users) {
    await adapter.createUser({
      id,
      email: `${id}@corp.test`,
      passwordHash: null,
      orgId,
      roles: orgId === null ? [] : ['member'],
      createdAt: new Date(START),
    });
  }
  return { auth, adapter, clock };
};

export const inviteToken = async (
  w: World,
  f: MemberInviteFlow,
  orgId: string,
  email: string,
): Promise<string> => {
  const { mail } = mailbox();
  return (await f.invite(w.auth, mail, { orgId, email, locale: 'en' })).token;
};
