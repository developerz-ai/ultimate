// Single responsibility: whether an actor holds later what it held at one moment. Facts are the app's own
// objects, and a scope, a rule or anybody who has one may write to it.

import type { Actor } from '@ultimat3/core';

/**
 * Asked later, `true` is a proof that `actorAuthority` still answers for this actor what it answers now,
 * where it names them at all; `false` says nothing, and the caller asks for the key. A key over 1,000 ids
 * is some fifty times the work of comparing them.
 *
 * It vouches for frozen facts that hold primitives and `Set`s of primitives, and compares each `Set` item
 * by item: one of the same size may hold another friend. For anything else it never says `true`.
 */
export const unmovedSince = (actor: Actor): (() => boolean) => {
  const sets: { readonly set: ReadonlySet<unknown>; readonly items: readonly unknown[] }[] = [];
  // Each field of the actor, then each fact: a value, never a getter, that nobody can put another for.
  const fixed = (held: object, isFixed: (value: unknown) => boolean): boolean =>
    Object.isFrozen(held) &&
    Object.values(Object.getOwnPropertyDescriptors(held)).every(
      (own) => 'value' in own && isFixed(own.value),
    );
  const known = fixed(actor.facts ?? {}, (value) => {
    if (isPrimitive(value)) return true;
    if (!isPlainSet(value) || !Object.isExtensible(value)) return false;
    const items = [...value];
    sets.push({ set: value, items });
    return items.every(isPrimitive);
  });
  if (!known || !fixed(actor, Object.isFrozen)) return () => false;
  return () =>
    sets.every(({ set, items }) => {
      if (set.size !== items.length || !isPlainSet(set) || !Object.isExtensible(set)) return false;
      let at = 0;
      for (const item of set) if (!Object.is(item, items[at++])) return false;
      return true;
    });
};

const isPrimitive = (value: unknown): boolean =>
  value === null || (typeof value !== 'object' && typeof value !== 'function');

/** A `Set` as `renderObject` takes one: of no subclass, with nothing of its own beside its items. */
const isPlainSet = (value: unknown): value is ReadonlySet<unknown> =>
  value instanceof Set &&
  Object.getPrototypeOf(value) === Set.prototype &&
  Reflect.ownKeys(value).length === 0;

/** The most values the facts of one person are followed to. Past it nobody can say that they held still. */
export const MAX_FOLLOWED = 1_000_000;

/** After what one object holds, so that no two shapes are followed alike. */
const END = Symbol('end');
const HOLE = Symbol('hole');
/** Before what `Object.keys` leaves out. */
const HIDDEN = Symbol('hidden');

/**
 * Asked later, whether the actor still holds what it held: for facts no key can name. Every list, `Set`,
 * `Map`, `Date` and plain object is compared by what is in it, down to the last; a function and a class
 * instance as the one it is. What an instance changes inside itself is not seen: it may keep it private,
 * and a service that counts how often it is asked is no other person. `false` past `MAX_FOLLOWED`.
 */
export const heldSince = (actor: Actor): (() => boolean) => {
  const held: unknown[] = [];
  if (!follow(actor, (value) => held.push(value) <= MAX_FOLLOWED)) return () => false;
  return () => {
    let at = 0;
    return follow(actor, (value) => Object.is(value, held[at++])) && at === held.length;
  };
};

/**
 * All that can be reached from `root`, in order: each thing itself, then what it holds. Whether `visit`
 * took each: at its first `false` nothing more is looked at. A stack and no recursion, for a list in a
 * list in a list is as deep as its author made it, and one step at a time, for it may be as long.
 */
const follow = (root: unknown, visit: (value: unknown) => boolean): boolean => {
  const met = new Set<unknown>();
  const open: Iterator<unknown>[] = [[root].values()];
  for (let inside = open.at(-1); inside !== undefined; inside = open.at(-1)) {
    const { done = false, value } = nextOf(inside);
    if (done) {
      open.pop();
      continue;
    }
    if (!visit(value)) return false;
    if (isPrimitive(value) || met.has(value)) continue;
    met.add(value);
    open.push(insideOf(value as object));
  }
  return true;
};

/** Nothing more where looking throws, as a proxy may: it is the one it is, like an instance. */
const nextOf = (inside: Iterator<unknown>): IteratorResult<unknown> => {
  try {
    return inside.next();
  } catch {
    return { done: true, value: undefined };
  }
};

function* insideOf(value: object): Generator<unknown> {
  const kind: unknown = Object.getPrototypeOf(value);
  // By what the language does, never by an iterator of the value's own, which may leave one out.
  if (value instanceof Date) yield Date.prototype.getTime.call(value);
  else if (value instanceof Set) yield* Set.prototype.values.call(value);
  else if (value instanceof Map)
    for (const entry of Map.prototype.entries.call(value)) yield* entry;
  else if (kind !== Object.prototype && kind !== null && !Array.isArray(value)) return;
  yield END;
  // Once, and as the property it is: asked for each time, a proxy may answer each time something else.
  // Told anything but a number, no index is walked here and each is followed by its name below.
  const told: unknown = Array.isArray(value)
    ? Object.getOwnPropertyDescriptor(value, 'length')?.value
    : 0;
  const length = typeof told === 'number' ? told : 0;
  for (let at = 0; at < length; at += 1) {
    const own = Object.getOwnPropertyDescriptor(value, at);
    if (own === undefined) yield HOLE;
    else {
      if (own.enumerable !== true) yield HIDDEN;
      yield held(own);
    }
  }
  for (const key of Reflect.ownKeys(value)) {
    // Followed above. By the name and not by its place, which a proxy may choose; `01` is no index.
    if (typeof key === 'string' && Number(key) < length && String(Number(key) >>> 0) === key)
      continue;
    const own = Object.getOwnPropertyDescriptor(value, key);
    if (own?.enumerable !== true) yield HIDDEN;
    yield key;
    yield held(own);
  }
  yield END;
}

/** A getter as the function it is: asking it would run the app's code. */
const held = (own: PropertyDescriptor | undefined): unknown => own?.get ?? own?.value;
