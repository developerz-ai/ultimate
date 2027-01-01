// Single responsibility: the cookie a renewed session had before, good for a few seconds more
// (`session: { rotationGraceMs }`). A request already on its way when the session was renewed carries the old one:
// a second tab, an island's fetch. It is let in as the session that goes on and is given nothing: no new cookie, no
// renewal, no credential. Why that is safe, and what it does not do: docs/history/auth.md.

import {
  type Actor,
  type Ctx,
  parentContext,
  timingSafeEqual,
  tryUseContext,
} from '@ultimat3/core';
import type { AuthSession } from './adapter';
import { AuthError } from './errors';
import { oursAsItCame } from './our-adapters';
import type { SessionPolicy, SessionRuntime } from './session';
import { sha256Hex } from './tokens';

/** A request on its way takes seconds. Longer, and a renewal no longer shuts out who copied the cookie before. */
export const MAX_ROTATION_GRACE_MS = 60_000;

/** A session looked up by the cookie it replaced. Marked on the object, for a caller outside any request. */
interface ByOldCookie {
  readonly byOldCookie?: unknown;
}

const isMarked = (one: AuthSession | Actor | undefined): boolean =>
  (one as ByOldCookie | undefined)?.byOldCookie === true;

/**
 * The session each request was let into by an old cookie. By the request and not by the object alone: an app that
 * answers an actor of its own, or reads the session again by its id, holds neither object that was marked.
 */
const letIn = new WeakMap<Ctx, string>();

/** The context the request began in: whatever scope the app opened since is a child of it. */
function requestOf(): Ctx | undefined {
  let ctx = tryUseContext();
  for (let outer = ctx; outer !== undefined; outer = parentContext(outer)) ctx = outer;
  return ctx;
}

const letInto = (): string | undefined => {
  const request = requestOf();
  return request === undefined ? undefined : letIn.get(request);
};

/** Whether this is the session a request was let into by the cookie that session replaced. */
export const byOldCookie = (session: AuthSession): boolean =>
  isMarked(session) || letInto() === session.id;

/** `session` as the request is given it that carries the cookie before it. */
export const markOldCookie = (session: AuthSession): AuthSession => {
  const request = requestOf();
  if (request !== undefined) letIn.set(request, session.id);
  const marked: AuthSession & ByOldCookie = { ...session, byOldCookie: true };
  return marked;
};

/** The mark handed on, from a session to its actor. */
export const markedAs = <T extends Actor>(actor: T, session: AuthSession): T =>
  isMarked(session) ? { ...actor, byOldCookie: true } : actor;

/** What the policy gives an old cookie; none, where it does not say. */
export const graceMs = ({ rotationGraceMs = 0 }: SessionPolicy): number => rotationGraceMs;

/** An adapter whose sessions may be elsewhere cannot do it in one step: said at `defineAuth`, never found out. */
export function assertGracePossible(adapter: object, policy: SessionPolicy): void {
  if (graceMs(policy) === 0 || oursAsItCame(adapter) !== undefined) return;
  const name = String(Reflect.get(adapter, 'name'));
  throw new AuthError({
    code: 'X_CONFIG_INVALID',
    cause: `defineAuth({ session: { rotationGraceMs } }) needs postgresAuthAdapter() or memoryAuthAdapter() as it comes, and the adapter "${name}" is neither or replaces one of its members: it cannot end a session and let its cookie open the next one in one step`,
    fix: 'defineAuth({ adapter: postgresAuthAdapter(), session: { rotationGraceMs: 10_000 } })   // or leave rotationGraceMs out: a renewed session then refuses its old cookie at once',
    meta: { option: 'session.rotationGraceMs' },
  });
}

/** The id of the session `token`'s was renewed into, while its grace lasts. Asked only where the id is unknown. */
export async function heirOf(
  { policy, store, clock }: SessionRuntime,
  { id, secret }: { readonly id: string; readonly secret: string },
): Promise<string | null> {
  if (graceMs(policy) === 0) return null;
  const heir = (await oursAsItCame(store)?.heirOf(id, clock.now())) ?? null;
  return heir !== null && timingSafeEqual(sha256Hex(secret), heir.tokenHash)
    ? heir.sessionId
    : null;
}

/** The same by the id alone, for whoever may end the session and never for whoever asks to be let in. */
export async function heirOfId(
  { policy, store, clock }: SessionRuntime,
  id: string,
): Promise<string | null> {
  if (graceMs(policy) === 0) return null;
  return (await oursAsItCame(store)?.heirOf(id, clock.now()))?.sessionId ?? null;
}

/**
 * Whatever outlasts the grace is not made in it: a passkey, an api key, a consent, an authenticator. Somebody
 * with a copy of the old cookie has these seconds and no way to stay. The person's own browser asks again.
 */
export const oldCookieRefused = (): AuthError =>
  new AuthError({
    code: 'X_FORBIDDEN',
    cause:
      'this request came with a session cookie that was replaced a moment ago, and what it asks for would outlast the seconds that cookie still has',
    fix: '// send the request again: the browser has the new cookie by now. In a test: use the cookie updatePrivileges() answered, not the one before it',
    callerFix: 'try again',
  });

/** `oldCookieRefused`, whoever the call names: it is the request that came with the old cookie. */
export function refuseOldCookie(actor: Actor | undefined = tryUseContext()?.actor): void {
  if (isMarked(actor) || letInto() !== undefined) throw oldCookieRefused();
}
