// A declared channel's subscribe decision: the tenant first (`channel-tenant.ts`), then the policy,
// with the params as input and the row the channel's own loader answered. Through
// `@ultimat3/query`'s `guardQuery`, the package's one authz seam — the call `policy-gate.ts` makes.

import { type Actor, actorAuthority, type Ctx, runWithContext } from '@ultimat3/core';
import { guardQuery, QueryDeniedError } from '@ultimat3/query';
import type { Channel } from './channel-decl';
import { assertChannelTenant, warnTenantUnchecked } from './channel-tenant';
import { isTenancyDenial, TopicForbiddenError } from './errors';
import { subscriberContext } from './policy-gate';

/**
 * A denial is `X_TOPIC_FORBIDDEN`. A loader or a rule that RAISED is not a denial and leaves as it
 * came, so the caller can tell an outage from a decision — `onActorChange` suspends the topic on one.
 *
 * Three answers are denials before any rule runs, because none is an outage:
 * - **a param naming a records entity's tenant column that is not the actor's org**
 *   (`assertChannelTenant`): every frame kind — records, events, presence — rides the seat this
   grants, so the tenant is the mechanism's to check, never a rule's to remember.
 * - **nobody, on a channel that decides on a row.** A loader runs AS the subscriber; with no actor
 *   it would run as the node, and a row is not something nobody is entitled to.
 * - **a loader the tenant guard refused** (`TENANCY_DENIAL_CODES`): the actor has no org, or names
 *   another one. That is the verdict about a removed member, not a store that could not answer.
 */
export async function authorizeChannel(
  channel: Channel,
  ctx: Ctx,
  actor: Actor | null,
  topic: string,
  params: Readonly<Record<string, string>>,
): Promise<void> {
  const contextFor = (who: Actor): Ctx => subscriberContext(ctx, who);
  assertChannelTenant(channel, actor, topic, params, contextFor);
  const loader = channel.row;
  if (loader === undefined) {
    decide(channel, ctx, actor, topic, params, null);
    return warnTenantUnchecked(channel, actor, params, contextFor);
  }
  if (actor === null) {
    throw new TopicForbiddenError({
      topic,
      actorId: null,
      reason: `channel "${channel.name}" decides on a row, and an anonymous socket has no actor to load one as`,
    });
  }
  // The loader and the rule run AS the subscriber, never as the node. Services are rebuilt for
  // this actor by `ctxOf`, the rule `withChildContext` follows.
  const scoped = subscriberContext(ctx, actor);
  let row: unknown;
  try {
    row = await runWithContext(scoped, async () => await loader({ params, ctx: scoped }));
  } catch (error) {
    if (!isTenancyDenial(error)) throw error;
    throw new TopicForbiddenError({
      topic,
      actorId: actor.id,
      reason: `channel "${channel.name}" reads a row outside this actor's tenant`,
    });
  }
  decide(channel, scoped, actor, topic, params, row);
  warnTenantUnchecked(channel, actor, params, contextFor);
}

function decide(
  channel: Channel,
  ctx: Ctx,
  actor: Actor | null,
  topic: string,
  params: Readonly<Record<string, string>>,
  row: unknown,
): void {
  try {
    guardQuery(channel.policy, { actor, input: params, row, ctx, query: channel.name }, 'live');
  } catch (error) {
    if (!(error instanceof QueryDeniedError)) throw error;
    throw new TopicForbiddenError({
      topic,
      actorId: actor === null ? null : actor.id,
      reason: `channel "${channel.name}" policy denied the subscribe`,
    });
  }
}

/**
 * Whether nothing a policy may ask tells two actors apart, as after most renewals of a grant. Two whose
 * facts have no text are told apart: nobody can say that they are not.
 */
export function sameAuthority(was: Actor | null, is: Actor | null): boolean {
  if (was === is) return true;
  if (was === null || is === null) return false;
  const authority = actorAuthority(was);
  return authority !== undefined && authority === actorAuthority(is);
}
