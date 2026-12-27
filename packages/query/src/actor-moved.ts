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

/** Between two objects in a listing, so that no two shapes are listed alike. */
const END = Symbol('end');

/**
 * Asked later, whether the actor still holds what it held: for facts no key can name. Every list, `Set`,
 * `Map`, `Date` and plain object is compared by what is in it, down to the last; a function and a class
 * instance as the one it is. What an instance changes inside itself is not seen: it may keep it private,
 * and a service that counts how often it is asked is no other person.
 */
export const heldSince = (actor: Actor): (() => boolean) => {
  const held = listed(actor);
  return () => {
    const now = listed(actor);
    return now.length === held.length && now.every((each, at) => Object.is(each, held[at]));
  };
};

/** All that can be reached from `root`, in order: each thing itself, then what it holds. */
const listed = (root: unknown): readonly unknown[] => {
  const list: unknown[] = [];
  const met = new Set<unknown>();
  // A stack and no recursion: a list in a list in a list is as deep as its author made it.
  const left: unknown[] = [root];
  while (left.length > 0) {
    const value = left.pop();
    list.push(value);
    if (isPrimitive(value) || met.has(value)) continue;
    met.add(value);
    const inside = lookedInto(value as object);
    for (let at = inside.length - 1; at >= 0; at -= 1) left.push(inside[at]);
  }
  return list;
};

/** Nothing where looking throws, as a proxy may: it is the one it is, like an instance. */
const lookedInto = (value: object): readonly unknown[] => {
  try {
    return insideOf(value);
  } catch {
    return [];
  }
};

const insideOf = (value: object): readonly unknown[] => {
  if (value instanceof Date) return [value.getTime(), END];
  const items =
    value instanceof Set ? [...value] : value instanceof Map ? [...value].flat() : undefined;
  const kind: unknown = Object.getPrototypeOf(value);
  const isPlain = kind === Object.prototype || kind === null || Array.isArray(value);
  if (items === undefined && !isPlain) return [];
  // A getter is listed as the function it is: asking it would run the app's code.
  const own = Reflect.ownKeys(value).flatMap((key) => {
    const at = Object.getOwnPropertyDescriptor(value, key);
    return [key, at?.get ?? at?.value];
  });
  return [...(items ?? []), END, ...own, END];
};
