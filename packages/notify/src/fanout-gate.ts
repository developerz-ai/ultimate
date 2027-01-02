// The two questions a send asks first: does `if` / `unless` still want it, and whose preferences
// allow it. Both are asked INSIDE the durable step that sends: the body replays from the top after a
// later `wait`, and an answer no step holds is taken again then, so a channel skipped at noon fired
// at one. A settled entry keeps its answer; a FAILED one is asked again, so an opt-out is obeyed.

import type { Ctx } from '@ultimat3/core';
import { mapBounded, runWithContext, useContext, withChildContext } from '@ultimat3/core';
import type { Walk } from './fanout-walk';
import { NOTIFY_DELIVERY_WIDTH } from './fanout-walk';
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

/** One event of a window: two orgs may answer one key. */
export const idOf = <Params>(walk: Walk<Params>, event: NotifyEvent<Params>): string =>
  JSON.stringify([orgOf(walk, event) ?? null, event.key]);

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
    const id = idOf(walk, event);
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

/**
 * An event as its window keeps it: with the person as its OWN run had them, `null` for what that run did
 * not know. What an older release put there says less (33.4 nothing, 33.5 the address alone), and is read
 * off the run that sends.
 */
export interface HeldEvent<Params> extends NotifyEvent<Params> {
  readonly to?: string | null;
  readonly locale?: string | null;
  readonly tz?: string | null;
}

export const heldEvent = <Params>(
  event: NotifyEvent<Params>,
  { to, locale, tz }: Recipient,
): HeldEvent<Params> => ({ ...event, to: to ?? null, locale: locale ?? null, tz: tz ?? null });

/** A held event apart again: the event as it happened, and whom it is for. */
export function unheld<Params>(
  { to, locale, tz, ...event }: HeldEvent<Params>,
  own: Recipient,
): { readonly event: NotifyEvent<Params>; readonly recipient: Recipient } {
  const known = (held: string | null | undefined, other: string | undefined) =>
    held === undefined ? other : (held ?? undefined);
  return {
    event,
    recipient: {
      ...own,
      to: known(to, own.to),
      locale: known(locale, own.locale),
      tz: known(tz, own.tz),
    },
  };
}

/** One person's closed window, oldest event first. */
export interface ClosedWindow<Params> {
  readonly recipient: Recipient;
  readonly events: readonly HeldEvent<Params>[];
}

export interface AllowedEvents<Params> {
  /** What is left of each window, by recipient: nobody who has nothing left. */
  readonly left: ReadonlyMap<Recipient, readonly HeldEvent<Params>[]>;
  /** `wants`, for an event left because its preferences could not be read: it throws what they threw. */
  readonly answered: (wants: EventGate<Params>) => EventGate<Params>;
}

/**
 * The preference gate over a chunk of closed windows. One read for every EVENT in them, about the people
 * who have it: a store may go by what the event is about (a muted project), and an answer about one says
 * nothing of the next. It is asked with the person as that event's own run had them: an opt-out kept by
 * address, or the quiet hours of a zone, were read for another org's. A read that fails is about its own
 * event, as a gate's is: thrown here, it ended the run for everybody in the chunk, whose windows are drained.
 */
export async function allowedEvents<Params>(
  walk: Walk<Params>,
  channel: string,
  windows: readonly ClosedWindow<Params>[],
): Promise<AllowedEvents<Params>> {
  const about = new Map<string, { event: NotifyEvent<Params>; people: Recipient[] }>();
  for (const { recipient, events } of windows) {
    for (const event of events) {
      const id = idOf(walk, event);
      const one = about.get(id) ?? { event, people: [] };
      one.people.push(unheld(event, recipient).recipient);
      about.set(id, one);
    }
  }
  const allowed = new Map<string, ReadonlySet<string>>();
  const unread = new Map<string, { readonly failed: unknown }>();
  await mapBounded(
    [...about],
    async ([id, { event, people }]) => {
      try {
        const left = await allowedBy(walk, channel, people, event);
        allowed.set(id, new Set(left.map((recipient) => recipient.id)));
      } catch (failed) {
        unread.set(id, { failed });
      }
    },
    { width: NOTIFY_DELIVERY_WIDTH },
  );
  const isLeft = (id: string, recipient: Recipient): boolean =>
    unread.has(id) || allowed.get(id)?.has(recipient.id) === true;
  return {
    left: new Map(
      windows.flatMap(({ recipient, events }) => {
        const left = events.filter((event) => isLeft(idOf(walk, event), recipient));
        return left.length === 0 ? [] : [[recipient, left] as const];
      }),
    ),
    answered: (wants) => async (event) => {
      const why = unread.get(idOf(walk, event));
      if (why !== undefined) throw why.failed;
      return wants(event);
    },
  };
}
