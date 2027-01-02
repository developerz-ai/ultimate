// `channel(name, { params, policy, catchUp, records, events })` — the ONLY way to declare a channel,
// and through its ref the only way to spell a topic. `channel(ref, { records, policy })` is the
// same declaration for a ref an island already holds (`channel-ref.ts`): the browser chunk then
// carries the name and params, never `@ultimat3/entity` (plan 101, slice 09).

import { assertCoded, type Ctx, type Row } from '@ultimat3/core';
import {
  type ProjectedEntity,
  type RecordProjection,
  recordProjection,
} from '@ultimat3/entity/record';
import type { QueryPolicy } from '@ultimat3/query';
import {
  type CatchUpRead,
  type ChannelHandle,
  type ChannelParams,
  type ChannelRefInit,
  catchUpReadOf,
  channelRef,
  fitsTopic,
  refuseChannel,
  SEGMENT,
  type Topic,
} from './channel-ref';
import { registerChannel } from './channel-registry';

export { type ChannelParams, type Topic, topic } from './channel-ref';

/** What `records: [posts]` accepts: anything `entity()` built. */
export type ChannelEntity = ProjectedEntity;

/** `recordProjection`, refused in this declaration's words rather than the entity's. */
function projectionFor(name: string, entity: ChannelEntity): RecordProjection {
  try {
    return recordProjection(entity);
  } catch {
    return refuseChannel(
      name,
      `records lists "${entity.$name}", which carries no record brand`,
      'list entities declared with entity() from @ultimat3/entity',
    );
  }
}

/**
 * A catch-up read is served on its own route (`GET /_x/query/<name>`) with the channel params as
 * input, so a read deciding with a WIDER policy hands any caller what the channel refuses — the
 * demo's inbox did (plan 101 R9). Identity, not equivalence: two rules cannot be compared, one
 * object can. A name-only read (a browser ref) carries no policy to hold.
 */
function assertCatchUpPolicy(
  name: string,
  read: CatchUpRead | undefined,
  policy: QueryPolicy,
): void {
  if (read === undefined || !('policy' in read)) return;
  if (read.policy === policy) return;
  const label = (value: unknown): string =>
    typeof value === 'object' && value !== null && typeof Reflect.get(value, 'label') === 'string'
      ? String(Reflect.get(value, 'label'))
      : 'an unlabelled policy';
  assertCoded(
    false,
    'X_CHANNEL_CATCHUP_POLICY_MISMATCH',
    `channel("${name}"): its catch-up read "${read.name || '(named at boot)'}" decides with ${label(read.policy)}, the channel with ${label(policy)} — the read is served with the channel params as input, so it would answer what the subscribe refuses`,
    `set the catch-up query's policy: to the same object channel("${name}", { policy }) passes — export the rule from the feature's policy.ts and import it in both files`,
  );
}

/** What only the server half declares: the rows it carries and who may join. */
export interface ChannelServerInit {
  /**
   * Evaluated on subscribe: the params are the input, and `row` is what the loader below answered
   * (`null` without one). REQUIRED, as on an `action` and a `query`: it was optional, and an omitted
   * one let any socket — anonymous included — join with any param and receive every committed row.
   * A public channel says so with `allow('public')`. Records are NOT gated per row by the policy —
   * the topic's params are its scope; only a row's TENANT is checked per member (`rowTenant`).
   */
  readonly policy: QueryPolicy;
  /**
   * The subject the policy decides about, loaded by the SURFACE before the rule runs — the same
   * split an action's `row:` makes, because a rule is synchronous and membership is a read.
   */
  readonly row?: ChannelRowLoader;
  /** Entities whose committed rows this channel carries as records, matched to params BY NAME. */
  readonly records?: readonly ChannelEntity[];
  /** Whether the channel also carries ephemeral `events` frames. */
  readonly events?: boolean;
}

export type ChannelInit<K extends string> = ChannelRefInit<K> & ChannelServerInit;

export type ChannelRowLoader = (args: {
  readonly params: Readonly<Record<string, string>>;
  readonly ctx: Ctx;
}) => unknown;

export interface Channel<K extends string = string> {
  readonly kind: 'channel';
  readonly name: string;
  readonly params: readonly K[];
  readonly policy: QueryPolicy;
  readonly row: ChannelRowLoader | undefined;
  readonly catchUp: string;
  readonly records: readonly RecordProjection[];
  readonly events: boolean;
  /** As its ref says. `false`: with `events`, and with nobody kept as being there (`keepsRoster`). */
  readonly presence?: boolean;
  /** The topic for one set of params — the one spelling both sides use. */
  topic(params: ChannelParams<K>): Topic;
  /**
   * The params a committed row of a listed entity belongs to: each param read off the row's
   * property of the SAME NAME. `null` when the row lacks one (a partial `before` image), or holds
   * one no topic can spell: another alphabet, or more characters than a topic may have.
   */
  paramsOf(row: Row): ChannelParams<K> | null;
}

/**
 * Registers the declaration (`channel-registry.ts`) — a second one of the same name is refused.
 *
 * The params-matching rule, decided here once: a row belongs to the topic whose params equal the
 * row's own properties of those names. So `channel('org-feed', { params: ['orgId'], policy, records:
 * [posts] })` carries every `posts` row on `org-feed.<row.orgId>`, and every listed entity must have
 * a column named after every param — refused at declaration, where the author is.
 */
export function channel<const K extends string>(name: string, init: ChannelInit<K>): Channel<K>;
export function channel<K extends string>(
  ref: ChannelHandle<K>,
  init: ChannelServerInit,
): Channel<K>;
export function channel<K extends string>(
  nameOrRef: string | ChannelHandle<K>,
  init: ChannelInit<K> | ChannelServerInit,
): Channel<K> {
  const ref =
    typeof nameOrRef === 'string' ? channelRef(nameOrRef, init as ChannelInit<K>) : nameOrRef;
  const name = ref.name;
  // The type requires it; this is the refusal a JS caller, or a cast, reaches.
  const policy = (init as Partial<ChannelServerInit>).policy;
  if (policy === undefined) {
    refuseChannel(
      name,
      'declares no policy, so any socket, anonymous included, could join and receive every row',
      "add policy: can('<resource>:read') to the channel() call, or policy: allow('public') for a channel anyone may join",
    );
  }
  // The type refuses it in a literal, and not in a variable with more in it than is asked for. Dropped
  // in silence, the channel would keep the roster it was told not to.
  if (typeof nameOrRef !== 'string' && 'presence' in init) {
    const said = `presence: ${String(init.presence)}`;
    refuseChannel(
      name,
      `says ${said} beside its ref, where the page that holds the ref cannot see it`,
      `move ${said} from the channel() call into the options of channelRef('${name}', { … }), beside what is there`,
    );
  }
  // It has no room to do without, so a page that asks who is there would be refused for nothing.
  if (ref.presence === false && init.events !== true) {
    refuseChannel(
      name,
      'says presence: false and declares no events, so there is no roster to do without',
      `add events: true to channel('${name}', { … }), or drop presence: false`,
    );
  }
  assertCatchUpPolicy(name, catchUpReadOf(ref), policy);
  // Rows are replayed after a gap by the catch-up read; a ref that names none can carry events only.
  // By the read declared, never its name: a declared query's name is stamped at boot, after this.
  if ((init.records ?? []).length > 0 && catchUpReadOf(ref) === undefined) {
    refuseChannel(
      name,
      'carries records and names no catchUp read, so a client that misses a frame could never be brought back up to date',
      `channelRef('${name}', { params: [/* … */], catchUp: rowsQuery }) // catchUp: the query that re-reads these rows — or drop records from channel() for an events-only channel`,
    );
  }
  const records = (init.records ?? []).map((entity) => {
    const projection = projectionFor(name, entity);
    for (const param of ref.params) {
      if (!Object.hasOwn(projection.schema.properties ?? {}, param)) {
        refuseChannel(
          name,
          `param "${param}" is not a column of "${projection.type}", so its rows match no topic`,
          `rename the param to a column every listed entity has, or drop ${projection.type} from records`,
        );
      }
    }
    return projection;
  });

  const declared: Channel<K> = Object.freeze({
    kind: 'channel' as const,
    name,
    params: ref.params,
    policy,
    row: init.row,
    get catchUp(): string {
      return ref.catchUp;
    },
    records,
    events: init.events === true,
    presence: ref.presence !== false,
    topic: ref.topic,
    paramsOf: (row: Row): ChannelParams<K> | null => {
      const params: Partial<Record<K, string>> = {};
      const spelled: string[] = [name];
      for (const param of ref.params) {
        const value = Object.hasOwn(row, param) ? row[param] : undefined;
        if (typeof value !== 'string' || !SEGMENT.test(value)) return null;
        params[param] = value;
        spelled.push(value);
      }
      // A text column may hold more than a topic can. Nobody could have joined that one, and a
      // `topic()` thrown here took the change from every other channel of the table with it.
      return fitsTopic(spelled) ? (params as ChannelParams<K>) : null;
    },
  });
  registerChannel(declared);
  return declared;
}
