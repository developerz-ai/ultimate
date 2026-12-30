// The two questions a send asks first: does `if` / `unless` still want it, and whose preferences
// allow it. Both are asked INSIDE the durable step that sends: the body replays from the top after a
// later `wait`, and an answer no step holds is taken again then, so a channel skipped at noon fired
// at one. A settled entry keeps its answer; a FAILED one is asked again, so an opt-out is obeyed.

import type { Ctx } from '@ultimat3/core';
import { runWithContext, useContext, withChildContext } from '@ultimat3/core';
import type { Walk } from './fanout-walk';
import type { NotifyEvent, Recipient } from './notification';
import type { ResolvedDelivery } from './plan';
import { notifyStores } from './stores';

/**
 * The org `event` is of, and not always the run's: a digest window is one PERSON's, so it holds the
 * events of every org they are in, and no answer about one org's event is an answer about another's.
 */
const orgOf = <Params>(walk: Walk<Params>, event: NotifyEvent<Params>): string | undefined =>
  walk.plan.tenantFor(event.params);

/**
 * `ask` under the org `event` is of: the run's own context for its own org's, and for another's one
 * derived from it that differs in the org alone, which is the one that event's own run would have asked
 * under. A gate that reads `ctx`, or a table through it, read the first org's opt-outs for both.
 */
const underOrgOf = <Params, T>(
  walk: Walk<Params>,
  event: NotifyEvent<Params>,
  ask: (ctx: Ctx) => Promise<T>,
): Promise<T> => {
  const org = orgOf(walk, event);
  if (org === orgOf(walk, walk.event)) return ask(walk.ctx);
  const actor = Object.freeze({ ...walk.ctx.actor, orgId: org });
  return runWithContext(walk.ctx, () => withChildContext({ actor }, () => ask(useContext())));
};

/** Whether this entry still wants to send `event`. */
export type EventGate<Params> = (event: NotifyEvent<Params>) => Promise<boolean>;

/**
 * `if` and `unless` for one entry in one pass, asked at most once per event: the answer is about
 * the event and never about a recipient, so twenty chunks share it. First asked by the entry's own
 * step, so after its `wait`: a five-minute delay whose condition went false in minute three sends
 * nothing.
 */
export function eventGate<Params>(
  walk: Walk<Params>,
  delivery: ResolvedDelivery<Params>,
): EventGate<Params> {
  const answers = new Map<string, Promise<boolean>>();
  const ask = (event: NotifyEvent<Params>): Promise<boolean> =>
    underOrgOf(walk, event, async (ctx) => {
      const gate = { event, ctx };
      if (delivery.when !== undefined && !(await delivery.when(gate))) return false;
      return delivery.unless === undefined || !(await delivery.unless(gate));
    });
  return (event) => {
    const id = JSON.stringify([orgOf(walk, event) ?? null, event.key]);
    const answered = answers.get(id) ?? ask(event);
    answers.set(id, answered);
    return answered;
  };
}

/**
 * The preference gate, ONE read per chunk and channel. The answer is intersected with the chunk:
 * an id the store invents reaches nobody.
 */
export async function allowedBy<Params>(
  walk: Walk<Params>,
  channel: string,
  chunk: readonly Recipient[],
  event: NotifyEvent<Params> = walk.event,
): Promise<readonly Recipient[]> {
  const ids = await underOrgOf(
    walk,
    event,
    async (ctx) =>
      new Set(
        await notifyStores().preferences.allowsMany({
          recipients: chunk,
          notifier: walk.plan.name,
          channel,
          event,
          ctx,
        }),
      ),
  );
  return chunk.filter((recipient) => ids.has(recipient.id));
}

/** One person's closed window, oldest event first. */
export interface ClosedWindow<Params> {
  readonly recipient: Recipient;
  readonly events: readonly NotifyEvent<Params>[];
}

/**
 * The preference gate over a chunk of closed windows: what is left of each, by recipient, and nobody
 * who has nothing left. One read for every org with an event in them, about the people who have one:
 * the run's own org is asked about the run's event, another about its newest.
 */
export async function allowedEvents<Params>(
  walk: Walk<Params>,
  channel: string,
  windows: readonly ClosedWindow<Params>[],
): Promise<ReadonlyMap<Recipient, readonly NotifyEvent<Params>[]>> {
  const orgs = new Map<
    string | undefined,
    { event: NotifyEvent<Params>; people: Set<Recipient> }
  >();
  for (const { recipient, events } of windows) {
    for (const event of events) {
      const org = orgs.get(orgOf(walk, event)) ?? { event, people: new Set() };
      if (event.at >= org.event.at) org.event = event;
      org.people.add(recipient);
      orgs.set(orgOf(walk, event), org);
    }
  }
  const own = orgOf(walk, walk.event);
  const allowed = new Map<string | undefined, ReadonlySet<Recipient>>();
  for (const [org, { event, people }] of orgs) {
    const asked = org === own ? walk.event : event;
    allowed.set(org, new Set(await allowedBy(walk, channel, [...people], asked)));
  }
  return new Map(
    windows.flatMap(({ recipient, events }) => {
      const left = events.filter((event) => allowed.get(orgOf(walk, event))?.has(recipient));
      return left.length === 0 ? [] : [[recipient, left] as const];
    }),
  );
}
