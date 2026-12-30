// Single responsibility: `signedIn()`, the rule for what any person may do once they have signed in and
// that no permission guards: their own profile, their devices, adding the authenticator they owe.

import { ALLOWED, denied, type Policy, type PolicyDecision, record } from './policy';
import { markPreInput } from './pre-input-brand';
import type { Actor } from './roles';
import { markSignedIn } from './scope-fix';

const SIGNED_IN = 'signed-in';

const decide = (actor: Actor | null): PolicyDecision => {
  if (actor === null || actor.kind === 'anonymous') {
    return denied('nobody is signed in', 'X_UNAUTHENTICATED');
  }
  if (actor.kind === 'user') return ALLOWED;
  // What a key or a worker may do is what its scopes name. A rule that names no permission would let
  // every key do it, whatever it was issued for.
  return denied(
    `a person has to be signed in, and this is ${actor.kind === 'agent' ? 'an agent' : 'a service'}`,
  );
};

/**
 * Any person who is signed in, whatever they hold: `allow()` minus strangers, and minus keys and
 * workers. Decided before the input is parsed. `mfa.requiredFor` leaves somebody no permission at all,
 * so this is the policy of the action they enrol with. Whose row it touches is the handler's to take
 * from `ctx.actor`, never from the input.
 */
export const signedIn = <I = unknown, R = unknown>(): Policy<I, R> => {
  const policy: Policy<I, R> = {
    kind: SIGNED_IN,
    label: SIGNED_IN,
    permissions: [],
    children: [],
    run: ({ actor }, recorder, depth = 0) => record(recorder, policy, depth, decide(actor)),
  };
  markSignedIn(policy);
  return markPreInput(policy, ({ actor }, recorder, depth) =>
    record(recorder, policy, depth, decide(actor)),
  );
};
