// Single responsibility: WHO an answer was computed for, as the one string a cache files it under.
// Every field of an actor, because a read and a prompt may use any of them. A fact this file cannot
// render has no key, and an answer with no key is never kept for anyone.

import { type Actor, isWithheldFact } from './actor';
import { canonicalJson } from './canonical-json';
import { keyedFingerprint } from './keyed-fingerprint';
import { logger } from './logger';

/** The one log message this writes: a subscriber matches `log.record`'s `message` against it. */
export const ACTOR_FACT_UNRENDERED = 'actor.fact_unrendered';

/**
 * The most text an actor's facts may render to, in characters. Past it they have no key. A list of
 * 10,000 ids is a third of it.
 */
export const MAX_RENDERED_FACTS = 1_048_576;

/** What an object is written with, whatever it holds: `Array()` and the separator. */
const BRACKETS = 8;

/** Sorted, de-duplicated: a set, so two orderings of one grant are one key. */
const grantSet = (values: readonly string[]): readonly string[] => [...new Set(values)].sort();

/**
 * All an actor holds beside its facts. The sign-in session, the language and the zone are named only
 * where one is set: a list of my sessions marks the current one, and it is not the same on two devices.
 */
const grantsOf = (actor: Actor): readonly unknown[] => {
  const { kind, id, orgId, roles, scopes, permissions, onBehalfOf, facts, ...own } = actor;
  const { sessionId, locale, tz, ...unnamed } = own;
  // A field added to `Actor` is a type error here until the key names it.
  unnamed satisfies Record<string, never>;
  return [
    kind,
    id,
    orgId ?? null,
    grantSet(roles),
    grantSet(scopes),
    grantSet(permissions),
    onBehalfOf === undefined ? null : [onBehalfOf.actorKind, onBehalfOf.actorId],
    ...(sessionId === undefined && locale === undefined && tz === undefined
      ? []
      : [{ sessionId, locale, tz }]),
  ];
};

/**
 * Who the actor is, what they were granted and which sign-in they came by, WITHOUT their facts: one id
 * is not one grant set, so the id alone is no key. For a key that never outlives the request, or that also holds the bytes of
 * the answer. Anything kept longer is filed under `actorAuthority`.
 *
 * JSON, never a joined string: an actor id is app data and may carry any separator, and a value that
 * can spell a boundary can spell somebody else's.
 */
export const grantAuthority = (actor: Actor): string => JSON.stringify(grantsOf(actor));

/**
 * `grantAuthority` and the actor's facts — what an answer kept past the request is filed under.
 * `undefined` when a fact cannot be rendered or was withheld: the caller keeps NOTHING for this
 * actor, since a key has to name everything the answer may depend on.
 *
 * The facts are a keyed fingerprint, never themselves: a key is stored, and a fact is app data.
 * In the order they are held in, as everything in them: a rule may read the first. Rendered on every
 * call and not kept per actor, because a `Set` in a frozen actor can still change.
 */
export const actorAuthority = (actor: Actor): string | undefined => {
  const facts = actor.facts ?? {};
  // A rule reads a fact under a symbol like any other, and no text says which symbol it was.
  const [unnamed] = Object.getOwnPropertySymbols(facts);
  if (unnamed !== undefined) {
    warn(String(unnamed), 'is declared under a symbol', unnamed.description);
    return undefined;
  }
  // Each own name, one that holds `undefined` too: a rule may ask whether the fact is there.
  const names = Object.getOwnPropertyNames(facts);
  if (names.length === 0) return grantAuthority(actor);
  const rendered: string[] = [];
  const walk: Walk = { open: new Set(), seen: new Map(), left: MAX_RENDERED_FACTS };
  for (const name of names) {
    const text = renderFact(facts, name, walk);
    if (text === undefined) {
      // A withheld one is fine where it was resolved: this process was never handed it.
      if (!isWithheldFact(facts, name)) warn(name);
      return undefined;
    }
    rendered.push(text);
  }
  return JSON.stringify([...grantsOf(actor), keyedFingerprint(rendered.join(), 'actor.facts')]);
};

/** One fact under its name, both paid for; `undefined` too where looking at it throws, as a proxy may. */
const renderFact = (facts: object, name: string, walk: Walk): string | undefined => {
  const key = quoted(walk, name);
  if (key === undefined) return undefined;
  try {
    const own = Object.getOwnPropertyDescriptor(facts, name);
    const text = own === undefined ? undefined : renderOwn(own, walk);
    return text === undefined ? undefined : `${key}:${text}`;
  } catch {
    return undefined;
  }
};

/** The objects above the one being rendered, every one met so far, and the characters still allowed. */
interface Walk {
  readonly open: Set<object>;
  readonly seen: Map<object, number>;
  left: number;
}

/**
 * The value as text that differs wherever a rule can tell two values apart, or `undefined` when part of
 * it has no such text: a function, a class instance (its private state is invisible), a getter, a
 * cycle, more than `MAX_RENDERED_FACTS`. The order of what it holds is in it, that it inherits nothing,
 * that nothing can be added to it, and what `renderOwn` says of each thing it holds. Core's `canonicalJson` folds the first onto `null` and `{}`, which is
 * why it is asked for leaves only.
 */
const render = (value: unknown, walk: Walk): string | undefined => {
  if (typeof value === 'function' || typeof value === 'symbol') return undefined;
  if (typeof value === 'string') return quoted(walk, value);
  if (typeof value !== 'object' || value === null) {
    return paid(walk, value === undefined ? 'undefined' : canonicalJson(value));
  }
  if (walk.open.has(value)) return undefined;
  // Written once and then by its number: a rule tells one object held twice from two alike, with
  // `===` or by asking a `Set` for it.
  const met = walk.seen.get(value);
  if (met !== undefined) return paid(walk, `Same(${met})`);
  walk.seen.set(value, walk.seen.size);
  // Paid before the descent, an empty one too, and its depth with it: a chain of lists is at the
  // bound some 1,400 levels down, long before the stack ends.
  if (!pay(walk, BRACKETS + walk.open.size)) return undefined;
  walk.open.add(value);
  const text = renderObject(value, walk);
  walk.open.delete(value);
  return text === undefined || Object.isExtensible(value) ? text : `Closed ${text}`;
};

/** What an object holds under one name, and how: hidden, fixed or kept, where it is any of them. */
const renderOwn = (own: PropertyDescriptor, walk: Walk): string | undefined => {
  if (!('value' in own)) return undefined;
  const how = `${own.enumerable ? '' : '!e'}${own.writable ? '' : '!w'}${own.configurable ? '' : '!c'}`;
  const text = pay(walk, how.length) ? render(own.value, walk) : undefined;
  return text === undefined ? undefined : `${how}${text}`;
};

const pay = (walk: Walk, characters: number): boolean => {
  walk.left -= characters;
  return walk.left >= 0;
};

/** One piece of text and the separator beside it, or `undefined` when the walk is over its bound. */
const paid = (walk: Walk, text: string): string | undefined =>
  pay(walk, text.length + 1) ? text : undefined;

/** A name or a string, `paid` for. Quoted it is no shorter, so one over the bound is not written out. */
const quoted = (walk: Walk, text: string): string | undefined =>
  text.length > walk.left ? undefined : paid(walk, canonicalJson(text));

const renderObject = (value: object, walk: Walk): string | undefined => {
  const kind: unknown = Object.getPrototypeOf(value);
  if (kind === Array.prototype) return renderArray(value as readonly unknown[], walk);
  // The three below hold what they hold in no own key, so one there is a value no text would name.
  const plain = kind === Object.prototype || kind === null;
  if (!plain && Reflect.ownKeys(value).length > 0) return undefined;
  if (kind === Date.prototype) return paid(walk, canonicalJson(value));
  if (kind === Set.prototype) return entries('Set', value as Set<unknown>, walk);
  if (kind === Map.prototype) return entries('Map', value as Map<unknown, unknown>, walk);
  if (!plain) return undefined;
  if (Object.getOwnPropertySymbols(value).length > 0) return undefined;
  const members: string[] = [];
  // Own names, enumerable or not: a sealed column of a row is own and hidden, and a rule may read it.
  for (const [name, own] of Object.entries(Object.getOwnPropertyDescriptors(value))) {
    const key = quoted(walk, name);
    const text = key === undefined ? undefined : renderOwn(own, walk);
    if (text === undefined) return undefined;
    members.push(`${key}:${text}`);
  }
  return `${kind === null ? 'Null' : ''}{${members.join()}}`;
};

/** By index and never spread, which reads a hole as the `undefined` it is not. */
const renderArray = (value: readonly unknown[], walk: Walk): string | undefined => {
  const texts: string[] = [];
  // `length` is the one own key an array has beside its items.
  let others = Reflect.ownKeys(value).length - 1;
  for (let at = 0; at < value.length; at += 1) {
    const own = Object.getOwnPropertyDescriptor(value, at);
    if (own !== undefined) others -= 1;
    const text = own === undefined ? paid(walk, 'hole') : renderOwn(own, walk);
    if (text === undefined) return undefined;
    texts.push(text);
  }
  if (others !== 0) return undefined;
  const fixed = Object.getOwnPropertyDescriptor(value, 'length')?.writable === false;
  return `${fixed ? 'Fixed' : ''}Array(${texts.join()})`;
};

/** In the order they were put in, which is the order a rule reads them in. */
const entries = (tag: string, items: Iterable<unknown>, walk: Walk): string | undefined => {
  const texts: string[] = [];
  for (const item of items) {
    const text = render(item, walk);
    if (text === undefined) return undefined;
    texts.push(text);
  }
  return `${tag}(${texts.join()})`;
};

/** Facts already warned about. Bounded by the facts an app declares. */
const warned = new Set<string>();

/** Test seam: the next fact that cannot be rendered warns again. */
export const resetFactWarnings = (): void => warned.clear();

const UNRENDERED = `holds a function, a class instance, a getter, a cycle, a list with properties of its own, something that throws when it is read, or more than ${MAX_RENDERED_FACTS} characters, its name and nesting counted`;

/** The most of a fact's name a line prints. */
const MAX_SHOWN = 80;

/** Once per fact per process, by NAME: a fact is app data, and no log line carries one. */
const warn = (named: string, why = UNRENDERED, called = named): void => {
  if (warned.has(named)) return;
  warned.add(named);
  const [fact, name] = [named.slice(0, MAX_SHOWN), called.slice(0, MAX_SHOWN)];
  logger.warn(ACTOR_FACT_UNRENDERED, {
    fact,
    cause: `the actor fact "${fact}" ${why}, which no cache key can name, so no answer is cached for an actor that has it`,
    fix: `withFacts(actor, { ${JSON.stringify(name)}: { id: value.id } })   # where that fact is resolved: a plain object, array, Set, Map, Date or primitive holding what the rules read`,
  });
};
