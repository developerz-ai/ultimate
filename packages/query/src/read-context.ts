// Single responsibility: the context one read runs in. An HTTP request's is written to while it runs, and
// a read is of the actor it was admitted for until it has answered: its callbacks are handed that one, and
// whoever asks `useContext()` finds it.

import type { Ctx } from '@ultimat3/core';
import {
  anonymousActor,
  ctxOf,
  runWithContext,
  tryUseContext,
  useContext,
  withChildContext,
} from '@ultimat3/core';
import type { QueryOptions } from './query';
import type { SqlSource } from './source';

/** The context each `pinned` one was made of: stores go by it, and it may hold another actor by now. */
const owns = new WeakMap<Ctx, Ctx>();
export const ownContext = (ctx: Ctx): Ctx => owns.get(ctx) ?? ctx;

/**
 * `ctx` with the actor it has now, for every callback of one read. One that `ctxOf` made cannot be given
 * another and is answered as it is. An HTTP request's is written to while it runs: its reads are handed
 * a copy, and its services, which follow the request's actor, are then made for this one.
 */
export function pinned(ctx: Ctx): Ctx {
  const own = Object.getOwnPropertyDescriptors(ctx);
  if (owns.has(ctx) || (Object.isFrozen(ctx) && 'value' in own.actor)) return ctx;
  const { actor } = ctx;
  let made: Ctx | undefined;
  const services = (): Ctx => {
    if (ctx.actor === actor) return ctx;
    made ??= runWithContext(ctx, () => withChildContext({ actor }, useContext));
    return made;
  };
  const late = Object.entries(own).flatMap(([name, { get, enumerable }]) =>
    get === undefined ? [] : [[name, { get: () => Reflect.get(services(), name), enumerable }]],
  );
  const held: Ctx = Object.create(Object.getPrototypeOf(ctx), {
    ...own,
    ...Object.fromEntries(late),
    actor: { value: actor, enumerable: true },
  });
  owns.set(held, ctx);
  return held;
}

/** `run` in the context a `pinned` one was made of, or in a child of it once that holds another actor. */
export const inside = <T>(ctx: Ctx, run: () => T): T =>
  ownContext(ctx).actor === ctx.actor
    ? runWithContext(ownContext(ctx), run)
    : insideChild(ctx, run);

/** `run` in a child that holds `ctx`'s actor to the end, whoever the request is given meanwhile. */
export const insideChild = <T>(ctx: Ctx, run: () => T): T =>
  runWithContext(ownContext(ctx), () => withChildContext({ actor: ctx.actor }, run));

/**
 * `inside`, for an answer that is waited for: whoever asks `useContext()` after a wait of its own finds
 * whom the request was given in the meantime. What a read said to somebody else is dropped, a refusal
 * too, and it is asked again in a child, which nobody can give another. For what may be asked twice. Not
 * in a child from the start: the rows `@ultimat3/entity` preloads for a request are kept per context.
 *
 * Not seen: a request given another actor and the first one back while one answer is on its way. A read
 * for somebody else is made `.as()` them, never by writing to `ctx.actor`.
 */
export async function answerInside<T>(ctx: Ctx, run: () => Promise<T>): Promise<T> {
  const own = ownContext(ctx);
  if (own.actor === ctx.actor) {
    try {
      const answer = await inside(ctx, run);
      if (own.actor === ctx.actor) return answer;
    } catch (error) {
      if (own.actor === ctx.actor) throw error;
    }
  }
  return await insideChild(ctx, run);
}

/**
 * `source`, executing `inside` the context it was BUILT in. A `from()` source produces its rows at
 * `execute()` (a tenant-scoped repository call, which derives its tenant from `tryUseContext()`), after
 * the build's frame returned. Every method runs there, `seek` and `total` and what they return too.
 */
export function executingAs<TRow>(ctx: Ctx, source: SqlSource<TRow>): SqlSource<TRow> {
  const { total, seek } = source;
  const bound = (make: () => SqlSource<TRow>) => executingAs(ctx, inside(ctx, make));
  return {
    toSQL: () => inside(ctx, () => source.toSQL()),
    shape: () => inside(ctx, () => source.shape()),
    execute: () => answerInside(ctx, () => source.execute()),
    ...(total === undefined ? {} : { total: () => bound(() => total.call(source)) }),
    ...(seek === undefined
      ? {}
      : { seek: (after, limit) => bound(() => seek.call(source, after, limit)) }),
  };
}

/**
 * A built read, its source bound to `ctx` when there is one. A live window built once on the sync
 * node, for nobody, is bound to none: it is read per subscriber tenant.
 */
export const boundTo = <T, B extends { readonly source: SqlSource<T> }>(
  ctx: Ctx | undefined,
  built: B,
): B => (ctx === undefined ? built : { ...built, source: executingAs(ctx, built.source) });

/**
 * Impersonation, in one place: keep the surrounding context whole — services,
 * clock, locale, trace — and swap only the actor. Policy models "nobody" as null;
 * core models it as the anonymous actor. Omitting `actor` touches no context at all.
 */
export function asActor<T>(options: QueryOptions, run: (ctx: Ctx) => Promise<T>): Promise<T> {
  if (options.actor === undefined) {
    // INSTALLED, never only handed over — the same fix `@ultimat3/action`'s `invoke` carries, for
    // the same reason: `@ultimat3/entity`'s tenant guard derives from `tryUseContext()`, so a read
    // built under an explicit `ctx` evaluated its policy against that actor and its row tenancy
    // against nobody. Absent a `ctx` this reinstalls the ambient one, which changes nothing.
    const ctx = pinned(options.ctx ?? useContext());
    return inside(ctx, () => run(ctx));
  }
  const patch = { actor: options.actor ?? anonymousActor() };
  const inChild = (): Promise<T> => run(useContext());
  const base = options.ctx === undefined ? tryUseContext() : ownContext(options.ctx);
  return base === undefined
    ? runWithContext(ctxOf(patch), inChild)
    : runWithContext(base, () => withChildContext(patch, inChild));
}
