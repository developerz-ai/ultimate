// Single responsibility: WHO an answer was computed for, as the one string a cache files it under.
// Identity, the grant set and the app's own facts, because a read and a prompt may use all three.
// A fact this file cannot render has no key, and an answer with no key is never kept for anyone.

import { type Actor, factNames, isWithheldFact } from './actor';
import { canonicalJson } from './canonical-json';
import { keyedFingerprint } from './keyed-fingerprint';
import { logger } from './logger';

/** The one log message this writes: a subscriber matches `log.record`'s `message` against it. */
export const ACTOR_FACT_UNRENDERED = 'actor.fact_unrendered';

/** Sorted, de-duplicated: a set, so two orderings of one grant are one key. */
const grantSet = (values: readonly string[]): readonly string[] => [...new Set(values)].sort();

const grantsOf = (actor: Actor): readonly unknown[] => [
  actor.kind,
  actor.id,
  actor.orgId ?? null,
  grantSet(actor.roles),
  grantSet(actor.scopes),
  grantSet(actor.permissions),
  actor.onBehalfOf === undefined ? null : [actor.onBehalfOf.actorKind, actor.onBehalfOf.actorId],
];

/**
 * Who the actor is and what they were granted, WITHOUT their facts: one id is not one grant set, so
 * the id alone is no key. For a key that never outlives the request, or that also holds the bytes of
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
 * Rendered on every call and not kept per actor, because a `Set` in a frozen actor can still change.
 */
export const actorAuthority = (actor: Actor): string | undefined => {
  const facts = actor.facts ?? {};
  const names = [...factNames(actor)].sort();
  if (names.length === 0) return grantAuthority(actor);
  const rendered: string[] = [];
  for (const name of names) {
    const own = Object.getOwnPropertyDescriptor(facts, name);
    const text = own !== undefined && 'value' in own ? render(own.value, new Set()) : undefined;
    if (text === undefined) {
      // A withheld one is fine where it was resolved: this process was never handed it.
      if (!isWithheldFact(facts, name)) warn(name);
      return undefined;
    }
    rendered.push(`${canonicalJson(name)}:${text}`);
  }
  return JSON.stringify([...grantsOf(actor), keyedFingerprint(rendered.join(), 'actor.facts')]);
};

/**
 * The value as text that differs whenever the value does, or `undefined` when part of it has no
 * such text: a function, a class instance (its private state is invisible), a getter, a cycle.
 * Core's `canonicalJson` folds those onto `null` and `{}`, which is why it is asked for leaves only.
 */
const render = (value: unknown, open: Set<object>): string | undefined => {
  if (value === undefined) return 'undefined';
  if (typeof value === 'function' || typeof value === 'symbol') return undefined;
  if (typeof value !== 'object' || value === null) return canonicalJson(value);
  if (open.has(value)) return undefined;
  open.add(value);
  const text = renderObject(value, open);
  open.delete(value);
  return text;
};

const renderObject = (value: object, open: Set<object>): string | undefined => {
  const kind: unknown = Object.getPrototypeOf(value);
  if (kind === Date.prototype) return canonicalJson(value);
  if (kind === Array.prototype) return list('Array', [...(value as readonly unknown[])], open);
  // Sorted once rendered: insertion order is not part of what a Set or a Map holds.
  if (kind === Set.prototype) return list('Set', [...(value as Set<unknown>)], open, true);
  if (kind === Map.prototype) return list('Map', [...(value as Map<unknown, unknown>)], open, true);
  if (kind !== Object.prototype && kind !== null) return undefined;
  if (Object.getOwnPropertySymbols(value).length > 0) return undefined;
  const members: string[] = [];
  // Own names, enumerable or not: a sealed column of a row is own and hidden, and a rule may read it.
  for (const [name, own] of Object.entries(Object.getOwnPropertyDescriptors(value))) {
    if (!('value' in own)) return undefined;
    if (own.value === undefined) continue;
    const text = render(own.value, open);
    if (text === undefined) return undefined;
    members.push(`${canonicalJson(name)}:${text}`);
  }
  return `{${members.sort().join()}}`;
};

const list = (
  tag: string,
  items: readonly unknown[],
  open: Set<object>,
  unordered = false,
): string | undefined => {
  const texts: string[] = [];
  for (const item of items) {
    const text = render(item, open);
    if (text === undefined) return undefined;
    texts.push(text);
  }
  return `${tag}(${(unordered ? texts.sort() : texts).join()})`;
};

/** Facts already warned about. Bounded by the facts an app declares. */
const warned = new Set<string>();

/** Test seam: the next fact that cannot be rendered warns again. */
export const resetFactWarnings = (): void => warned.clear();

/** Once per fact per process, by NAME: a fact is app data, and no log line carries one. */
const warn = (fact: string): void => {
  if (warned.has(fact)) return;
  warned.add(fact);
  logger.warn(ACTOR_FACT_UNRENDERED, {
    fact,
    cause: `the actor fact "${fact}" holds a function, a class instance, a getter or a cycle, which no cache key can name, so no answer is cached for an actor that has it`,
    fix: `withFacts(actor, { ${JSON.stringify(fact)}: { id: value.id } })   # where that fact is resolved: a plain object, array, Set, Map, Date or primitive holding what the rules read`,
  });
};
