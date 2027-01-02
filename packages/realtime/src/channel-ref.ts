// A channel's CLIENT half: its name, params and catch-up read, and the one topic builder — no
// entity, no policy, no registration. An island holds this; the server declares the same ref's
// records and policy with `channel(ref, { … })`, so name and params are written once.
//
// The topic refusal comes from `page-errors.ts`, so this chunk carries neither `@ultimat3/entity`
// nor the sync node's refusal classes, `errors.ts` or its server titles.

import { assertCoded } from '@ultimat3/core/page';
import { TopicForbiddenError } from './page-errors';

/** Branded so a raw string can never be published to; `topic()` is the only constructor. */
export type Topic = string & { readonly __ultimateTopic: unique symbol };

export const SEGMENT = /^[A-Za-z0-9_-]+$/;

/** A visitor picks a param, and a topic is part of a subject and of a key: past this, neither fits. */
export const MAX_TOPIC_LENGTH = 2_048;

/** Whether these segments, joined, are short enough to be a topic. */
export const fitsTopic = (segments: readonly string[]): boolean =>
  segments.join('.').length <= MAX_TOPIC_LENGTH;

/** `topic('org', orgId, 'cursors')` -> `org.<orgId>.cursors`. Segments are validated, never escaped. */
export function topic(...parts: readonly (string | number)[]): Topic {
  const segments = parts.map((part) => String(part));
  for (const segment of segments) {
    if (!SEGMENT.test(segment)) {
      throw new TopicForbiddenError({
        topic: segments.join('.'),
        actorId: null,
        reason: `segment "${segment}" must match ${SEGMENT.source} (dots and wildcards are reserved)`,
      });
    }
  }
  const spelled = segments.join('.');
  if (!fitsTopic(segments)) {
    throw new TopicForbiddenError({
      topic: `${spelled.slice(0, 80)}…`,
      actorId: null,
      reason: `it is ${spelled.length} characters, over the ${MAX_TOPIC_LENGTH} a topic may be`,
    });
  }
  return spelled as Topic;
}

export type ChannelParams<K extends string> = Readonly<Record<K, string>>;

export interface ChannelRefInit<K extends string> {
  /** Ordered param names. Each becomes one topic segment, so each value is a segment-safe string. */
  readonly params: readonly K[];
  /**
   * The read a client re-runs on `replay-gap` or a new epoch — a query, by name. Read on every
   * access, never at declaration: `registerQueries()` stamps a declared query's name at boot.
   * Omitted on an events-only channel: with no `records` nothing is replayed, so a gap restarts
   * the cursor and reads nothing — and `channel(ref, { records })` refuses a ref without one.
   */
  readonly catchUp?: CatchUpRead | undefined;
  /**
   * `false`: a channel with `events` keeps nobody as being there, so a join, a beat and a leave write and
   * read no roster on the bus. The subscription to the topic stays, and so does the comparison of a page's
   * `position`. Said here, on the half both sides hold: `usePresence` refuses such a ref,
   * and would else show an empty room. Default: `true`.
   */
  readonly presence?: boolean | undefined;
}

/**
 * The read a client re-runs, as the declaration passed it: a declared query carries its `policy`,
 * which `channel()` holds to the channel's own (`X_CHANNEL_CATCHUP_POLICY_MISMATCH`); a browser
 * ref passes the name alone, and the server half cannot second-guess what it was not handed.
 */
export interface CatchUpRead {
  readonly name: string;
  readonly policy?: unknown;
}

/** What a browser subscribes by — `useChannel(ref, params)`. */
export interface ChannelHandle<K extends string = string> {
  readonly kind: 'channel-ref';
  readonly name: string;
  readonly params: readonly K[];
  /** The catch-up query's name; `''` for an events-only ref, which reads nothing on a gap. */
  readonly catchUp: string;
  /** `false`: nobody is kept as being there, and `usePresence` refuses it. */
  readonly presence?: boolean;
  /** The topic for one set of params — the one spelling both halves use. */
  topic(params: ChannelParams<K>): Topic;
}

/** Each ref's catch-up read as declared — held off the frozen ref so the ref's shape stays its own. */
const READS = new WeakMap<ChannelHandle, CatchUpRead>();

/** The catch-up read a ref was built with; `undefined` for a handle `channelRef` did not build. */
export function catchUpReadOf(ref: ChannelHandle): CatchUpRead | undefined {
  return READS.get(ref);
}

export function refuseChannel(name: string, detail: string, fix: string): never {
  assertCoded(false, 'X_CHANNEL_DECLARATION_INVALID', `channel("${name}"): ${detail}`, fix);
}

/** Refuses a bad name or a repeated param, and builds the ref. `channel()` is built on this. */
export function channelRef<const K extends string>(
  name: string,
  init: ChannelRefInit<K>,
): ChannelHandle<K> {
  if (!SEGMENT.test(name)) {
    refuseChannel(
      name,
      `the name must match ${SEGMENT.source}`,
      `rename it, e.g. channel('org-feed', …)`,
    );
  }
  if (new Set(init.params).size !== init.params.length) {
    refuseChannel(name, 'a param is listed twice', 'list each param once in params: [...]');
  }
  // `Object.hasOwn`, never a bare `params[param]`: params arrive off a subscribe frame, and an
  // inherited member would spell a topic nobody declared. Absent is `''`, which `topic()` refuses.
  const topicOf = (params: ChannelParams<K>): Topic =>
    topic(name, ...init.params.map((param) => (Object.hasOwn(params, param) ? params[param] : '')));
  const ref: ChannelHandle<K> = Object.freeze({
    kind: 'channel-ref' as const,
    name,
    params: init.params,
    get catchUp(): string {
      return init.catchUp?.name ?? '';
    },
    presence: init.presence !== false,
    topic: topicOf,
  });
  if (init.catchUp !== undefined) READS.set(ref, init.catchUp);
  return ref;
}
