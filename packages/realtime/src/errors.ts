// Realtime's X_* codes. Every throw in this package goes through one of these classes so
// the same string renders in the terminal, the browser overlay, and `--json`.

import { isFixShellSafe, renderFixShellArg } from '@ultimat3/core';
// The owned codes and their titles are two LISTED modules (`sideEffects`), imported bare here and
// from the barrels: `error-titles.ts` (every code a page can raise or receive, in every island
// chunk) and `error-titles-server.ts` (the replicator's, the feed's, the boot's). So this module is
// side-effect-free and a chunk keeps only the classes it constructs; the union is re-exported.
import './error-titles';
import './error-titles-server';
import {
  REALTIME_PAGE_ERROR_TITLES,
  REALTIME_PAGE_OWNED_ERROR_CODES,
  type RealtimePageErrorCode,
} from './error-titles';
import {
  REALTIME_SERVER_ERROR_TITLES,
  REALTIME_SERVER_OWNED_ERROR_CODES,
  type RealtimeServerErrorCode,
} from './error-titles-server';
import { RealtimeError } from './realtime-error';

export {
  REALTIME_PAGE_ERROR_TITLES,
  REALTIME_PAGE_OWNED_ERROR_CODES,
  type RealtimePageErrorCode,
} from './error-titles';
export {
  REALTIME_SERVER_ERROR_TITLES,
  REALTIME_SERVER_OWNED_ERROR_CODES,
  type RealtimeServerErrorCode,
} from './error-titles-server';

/** Every code this package declares and owns: the page's and the server's. */
export const REALTIME_OWNED_ERROR_CODES = [
  ...REALTIME_PAGE_OWNED_ERROR_CODES,
  ...REALTIME_SERVER_OWNED_ERROR_CODES,
] as const;

export type RealtimeOwnedErrorCode = RealtimePageErrorCode | RealtimeServerErrorCode;

/** Every owned code's title. Composed, never declared here: a new code goes in one of the two. */
export const REALTIME_ERROR_TITLES = Object.freeze<Record<RealtimeOwnedErrorCode, string>>({
  ...REALTIME_PAGE_ERROR_TITLES,
  ...REALTIME_SERVER_ERROR_TITLES,
});

/**
 * `X_NOT_IMPLEMENTED` is `@ultimat3/core`'s, and `X_FORBIDDEN` — thrown by the surface denials this
 * package renders — is `@ultimat3/policy`'s. Neither is titled here: the owner writes the one title
 * every surface renders, and a copy kept alongside it is a copy that goes stale unnoticed.
 *
 * `X_TIMEOUT` is core's too — titled in `CORE_CODE_TITLES` and classified `retryable` there, which
 * is what a blown deadline owes a caller. Borrowed rather than owned for the same reason
 * `@ultimat3/http` borrows it (`HTTP_BORROWED_ERROR_CODES`): the concept is core's, and a title
 * registered here would throw `X_ERROR_CODE_DUPLICATE` at import.
 */
export const REALTIME_BORROWED_ERROR_CODES = ['X_NOT_IMPLEMENTED', 'X_TIMEOUT'] as const;

/**
 * The two codes an authz **decision** carries. Everything else a gate throws — a rule that reached
 * for a row and timed out, a predicate with a typo in it — is a failure to reach a decision at all,
 * and reading one as "denied" publishes an outage as a permission change: rows leave the screen,
 * `live.rows_denied` ticks up, and nothing ever pages anyone.
 */
export const POLICY_DENIAL_CODES: ReadonlySet<string> = new Set([
  'X_FORBIDDEN',
  'X_UNAUTHENTICATED',
]);

/**
 * `@ultimat3/entity`'s tenant guard refusing a read FOR THIS ACTOR: it carries no org, names
 * another one, or reached across tenants without the capability. Verdicts about who is asking, so
 * a channel's row loader raising one is a denial. `X_TENANCY_UNSCOPED` is deliberately absent —
 * that is a query written without a tenant predicate, which is the app's defect and no decision.
 * Spelled by name, never matched by prefix: a code's meaning is its owner's, not its shape's.
 */
export const TENANCY_DENIAL_CODES: ReadonlySet<string> = new Set([
  'X_TENANCY_ACTOR_ORG_REQUIRED',
  'X_TENANCY_ACTOR_MISMATCH',
  'X_TENANCY_CROSS_DENIED',
]);

/** True when the tenant guard decided against the actor — see `TENANCY_DENIAL_CODES`. */
export function isTenancyDenial(error: unknown): boolean {
  return TENANCY_DENIAL_CODES.has(codeOf(error) ?? '');
}

/**
 * The sync protocol's answer to "which of these is a 4xx". A denied topic, a subscription cap, a
 * skewed protocol version and a cursor that fell out of the buffer are all conditions the CLIENT
 * caused and the ack frame already explains — so an error monitor that held them would be a log
 * nobody reads. Everything else, including an accidental `TypeError`, is this node's fault.
 * Kept beside the code list so the two cannot drift, and it spreads the denial codes rather than
 * respelling them: a denial is always the client's own condition.
 */
export const REALTIME_CLIENT_FAULT_CODES: ReadonlySet<string> = new Set([
  ...POLICY_DENIAL_CODES,
  'X_TOPIC_FORBIDDEN',
  'X_SUBSCRIPTION_LIMIT',
  'X_SUBSCRIPTION_ID_TAKEN',
  // The client is the one sending too fast, and it is the one that can stop.
  'X_FRAME_RATE_LIMIT',
  'X_PROTOCOL_VERSION',
  'X_LIVE_QUERY_UNKNOWN',
  'X_CURSOR_STALE',
  'X_REBASE_CONFLICT',
  // The credential is the client's to send; the node deciding it has none is not this node failing.
  // Its twin, `X_SOCKET_AUTH_UNAVAILABLE`, is deliberately absent — that one IS this node failing.
  'X_SOCKET_UNAUTHENTICATED',
]);

/** True when the client is the one who can fix it, so the node must not page anyone about it. */
export function isClientFault(error: unknown): boolean {
  return REALTIME_CLIENT_FAULT_CODES.has(codeOf(error) ?? '');
}

/**
 * True when a gate **decided** against the actor, false when it never got that far. The gates take
 * arbitrary functions — `LiveQueryDefinition.authorize` and `.visible` are supplied by the caller —
 * so the question is asked of the error's code rather than of a class this package could import.
 */
export function isPolicyDenial(error: unknown): boolean {
  return POLICY_DENIAL_CODES.has(codeOf(error) ?? '');
}

/** The `X_*` code an unknown throw carries, or `null` — the one place that reads it off `unknown`. */
function codeOf(error: unknown): string | null {
  if (typeof error !== 'object' || error === null || !('code' in error)) return null;
  const code = (error as { code: unknown }).code;
  return typeof code === 'string' ? code : null;
}

/** Every code realtime can throw through `RealtimeError`: the ones it owns plus the borrowed one. */
export const REALTIME_ERROR_CODES = [
  ...REALTIME_OWNED_ERROR_CODES,
  ...REALTIME_BORROWED_ERROR_CODES,
] as const;

export type RealtimeErrorCode = (typeof REALTIME_ERROR_CODES)[number];

export {
  CursorStaleError,
  LocalStoreUnavailableError,
  OfflineQueueAbandonedError,
  OfflineQueueFullError,
  ProtocolVersionError,
  RealtimeUninstalledError,
  RebaseConflictError,
  RecordRejectedError,
  ServerRenderLiveError,
  SyncUnconfiguredError,
} from './page-errors';
// Re-exported, never re-declared: `RealtimeError` lives in `realtime-error.ts`, the four
// replication errors in `replication-errors.ts` and the browser-reachable refusals in
// `page-errors.ts`, and the code table in `error-titles.ts`, so this file is the server's refusals.
// Every name is still importable from `./errors`, which is what the `pg-*` modules and the barrel
// already do; a browser module imports `./page-errors` so it does not load these classes.
export { RealtimeError } from './realtime-error';
export {
  ReplicaIdentityError,
  ReplicationFailedError,
  ReplicationProtocolError,
  ReplicationSlotInvalidatedError,
  ReplicationSlotRecreatedError,
  ReplicationTlsError,
  ReplicatorSlotHeldError,
} from './replication-errors';

/** Subscribe (or an actor change) denied by the topic's policy. Never leaks the topic's data. */
export class TopicForbiddenError extends RealtimeError {
  constructor(args: { topic: string; actorId: string | null; reason: string }) {
    super({
      code: 'X_TOPIC_FORBIDDEN',
      cause: `actor ${args.actorId ?? '<anonymous>'} may not subscribe to "${args.topic}": ${args.reason}`,
      // The topic's first segment is its channel's name; the policy on that declaration decides.
      fix: 'x policy list --json   # then widen the policy on the channel() declaration this topic belongs to, or subscribe as an actor it allows',
    });
  }
}

/**
 * Load shedding, not a crash: a socket, a tenant, an actor or this node asked for more than its cap.
 *
 * `knob` is the option that raises it, and it is passed rather than derived because the `node`
 * scope has more than one — a live-query entry ceiling and a channel-topic ceiling are two
 * different numbers on two different objects. Every scope but `actor` names a CONSTRUCTOR option:
 * those have no `app.config.ts` field, and a fix naming a field that does not exist is an
 * instruction that cannot be followed. The actor cap is the one that is app config —
 * `realtime.maxSubscriptionsPerActor` — so its fix names that key and that file first, then the
 * registry option a host that builds its own `LiveQueryRegistry` sets instead.
 */
export class SubscriptionLimitError extends RealtimeError {
  constructor(args: {
    scope: 'socket' | 'tenant' | 'actor' | 'node';
    id: string;
    limit: number;
    knob?: string;
  }) {
    const knob = args.knob ?? (args.scope === 'socket' ? 'maxPerSocket' : 'maxPerTenant');
    // A channel topic's cap has its own option, and what frees room is a channel, not a query.
    const topics = knob.startsWith('maxTopics');
    super({
      code: 'X_SUBSCRIPTION_LIMIT',
      cause: `${args.scope} ${args.id} reached the subscription cap of ${args.limit}`,
      fix:
        args.scope === 'actor' && !topics
          ? `defineConfig({ realtime: { maxSubscriptionsPerActor: ${args.limit * 2} } })   # in app.config.ts — realtime.maxSubscriptionsPerActor; or maxPerActor on new LiveQueryRegistry({…}) where a host builds its own; or unsubscribe unused live queries`
          : `{ ${knob}: ${args.limit * 2} }   # ${topics ? 'on the ChannelHub this sync node is built with — or release the channels no page shows' : 'where this sync node is constructed — or unsubscribe unused live queries'}`,
    });
  }
}

/**
 * One socket sent frames faster than the node will route them. The accept budget spends a token
 * per UPGRADE, so before this existed an authenticated socket — the cheapest possible foothold —
 * could drive an unbounded number of subscribe frames into a DB read, a presence write and a
 * fleet-wide publish each, with nothing between the frame and the work.
 *
 * A client fault, so it never pages anyone: the ack frame carries this and the client backs off.
 */
export class FrameRateLimitError extends RealtimeError {
  constructor(args: { socketId: string; perSecond: number }) {
    super({
      code: 'X_FRAME_RATE_LIMIT',
      cause: `socket ${args.socketId} exceeded ${args.perSecond} frames per second`,
      fix: `syncNode({ maxFramesPerSecond: ${args.perSecond * 2} })   # or batch subscribes into one frame per subscription and retry after the delay`,
    });
  }
}

/**
 * The client chose a subscription id it is already using on this socket. Refused rather than
 * replaced: attaching over it would strand the earlier subscription inside its query entry, where
 * nothing can unsubscribe it and the entry's matcher and shared window are never freed.
 */
export class SubscriptionIdTakenError extends RealtimeError {
  constructor(args: { sid: string; socketId: string }) {
    super({
      code: 'X_SUBSCRIPTION_ID_TAKEN',
      cause: `socket ${args.socketId} already holds a live subscription with sid "${args.sid}"`,
      fix: 'crypto.randomUUID()   # a fresh sid with each subscribe frame — what the bundled client uses',
    });
  }
}

/** The fanout bus is down. `sync` nodes are stateless, so this is always recoverable. */
export class TransportUnavailableError extends RealtimeError {
  constructor(args: { transport: string; reason: string; fix?: string }) {
    super({
      code: 'X_TRANSPORT_UNAVAILABLE',
      cause: `transport "${args.transport}" is unavailable: ${args.reason}`,
      // Names the key `selectTransport` actually reads, and a command that actually exists.
      fix: args.fix ?? 'x doctor — then check NATS_URL points at a reachable nats-server',
    });
  }
}

/**
 * A message over the server's `max_payload`: refused for what it is, by a bus that is up. The code is
 * the one this refusal has always carried; `busAway` tells them apart, because waiting for the bus
 * and sending the same bytes again never ends.
 */
export class TransportPayloadError extends RealtimeError {
  constructor(args: { transport: string; subject: string; bytes: number; limit: number }) {
    super({
      code: 'X_TRANSPORT_UNAVAILABLE',
      cause: `transport "${args.transport}" takes at most ${args.limit} bytes in one message (the server's max_payload), and the one for ${args.subject} is ${args.bytes}`,
      fix: 'await publishChannelEvent(channel, params, { id })   # the id, and the reader fetches the rest; or raise max_payload in the NATS server config',
    });
  }
}

/**
 * A `sync` node that can hear no change: a real database, the in-process bus, and no replicator in
 * this process. A replicator in another process publishes into ITS in-process bus, so every live
 * query and channel here is silent, with no error on either side. Refused at boot, where the
 * topology is known, rather than discovered as a live feature that never updates.
 */
export class RealtimeTopologyError extends RealtimeError {
  constructor() {
    super({
      code: 'X_REALTIME_TOPOLOGY',
      cause:
        'role sync runs on an external database over the in-process transport with no replicator in this process, so no committed change can reach it',
      // Since 31.0.0 the env is the bus (`selectTransport`): NATS_URL set is NATS. A bus of the
      // app's own is `transport` in its runtime.ts — the line to paste, never a setter to call.
      fix: 'export NATS_URL=nats://<host>:4222   # for every realtime role (web, sync, replicator) — or, for a bus of your own, add transport: myTransport to export const runtime = { … } in apps/<app>/runtime.ts — or run the replicator in this process: x dev --role sync,replicator',
    });
  }
}

/**
 * The bytes on the bus socket are not the protocol we speak: an unknown NATS verb, a header block
 * that is not `NATS/1.0`, a JetStream reply in a shape the API never produces. Always a version or
 * configuration mismatch rather than a transient fault, so reconnecting to the same server cannot
 * help — which is exactly why it is a different code from `X_TRANSPORT_UNAVAILABLE`.
 */
export class TransportProtocolError extends RealtimeError {
  constructor(args: { transport: string; stage: string; detail: string; fix?: string }) {
    super({
      code: 'X_TRANSPORT_PROTOCOL',
      cause: `transport "${args.transport}" ${args.stage}: ${args.detail}`,
      fix:
        args.fix ??
        'docker run -d -p 4222:4222 nats:2.11-alpine -js   # the bus must be nats-server >= 2.11 with JetStream — or point NATS_URL at one',
    });
  }
}

/**
 * A subscribable read projected a row with no usable `id`. Patches, cursors and the local store all
 * address a row by a text `id`, so such a row cannot be delivered — and delivering it anyway
 * produces a subscription that looks correct until the first update nobody can apply.
 *
 * `idType` is set when the row HAS an id that is neither text nor a safe integer (the one numeric
 * shape the change feed and the snapshot both stringify): "select the primary key" is then the
 * wrong instruction, because the key is selected.
 */
export class LiveRowUnidentifiedError extends RealtimeError {
  constructor(args: { query: string; keys: readonly string[]; idType?: string }) {
    const columns = args.keys.join(', ') || 'none';
    super(
      args.idType === undefined
        ? {
            code: 'X_LIVE_ROW_UNIDENTIFIED',
            cause: `live query "${args.query}" returned a row with no id (columns: ${columns})`,
            // The command when the name travels, the list when it does not — then the sql() edit.
            fix: isFixShellSafe(args.query)
              ? `x queries show ${renderFixShellArg(args.query, 'name')} --json   # select the primary key in its sql(), or drop live: true from it`
              : 'x queries list --json   # select the primary key in its sql(), or drop live: true from it',
          }
        : {
            code: 'X_LIVE_ROW_UNIDENTIFIED',
            cause: `live query "${args.query}" returned a row whose id is a ${args.idType}, not text or a safe integer — a live row is addressed by a text id, so project the key as text (a uuid or text column) or drop live: true from the query`,
            // A name the shell would not read verbatim does not travel: the list names it instead.
            fix: isFixShellSafe(args.query)
              ? `x queries show ${renderFixShellArg(args.query, 'name')} --json`
              : 'x queries list --json',
          },
    );
  }
}

/**
 * A `subscribe` frame named a live query this node does not have. Distinct from a version skew
 * because the two have opposite instructions: this one was reported as `X_PROTOCOL_VERSION`, whose
 * fix is "x build && redeploy the client" — and redeploying a client that spells the name the same
 * way changes nothing, while the registry that would have shown the mismatch never gets opened.
 * A misspelling and an unregistered query produce the same frame, so the fix names both.
 *
 * The name it prints is the one the client sent; the registry is never enumerated back over the
 * wire, because an unauthenticated socket asking for "a" through "zz" is not entitled to a list of
 * every read this app declares.
 *
 * `fix` is the command and nothing else. What to do with what it prints belongs in `cause`: a fix
 * line is pasted into a shell, so prose appended to it is a command that does not run.
 */
export class LiveQueryUnknownError extends RealtimeError {
  constructor(args: { name: string }) {
    super({
      code: 'X_LIVE_QUERY_UNKNOWN',
      cause: `no live query is registered as "${args.name}" on this node — subscribe under a name the registry prints, or pass the query to defineApi({ queries }) if it is missing`,
      fix: 'x queries list --json',
    });
  }
}

/**
 * The app's `authenticate` decided this upgrade belongs to nobody. A **decision**, so it is the
 * client's own condition and never pages anyone: the refusal is the whole point of the hook.
 *
 * Distinct from `X_TOPIC_FORBIDDEN`, which is a subscriber that got a socket and then asked for
 * something it may not have. This one never gets a socket at all — a websocket refused after the
 * upgrade is a connection the client must tear down to learn about.
 */
export class SocketUnauthenticatedError extends RealtimeError {
  constructor(args: { reason: string }) {
    super({
      code: 'X_SOCKET_UNAUTHENTICATED',
      cause: `the websocket upgrade was refused: ${args.reason}`,
      fix: 'syncNode({ authenticate })   # send the credential it reads on the upgrade request, or return an anonymous Actor from it to admit this socket',
    });
  }
}

/**
 * One principal — an actor, or an anonymous caller's network — already holds this node's per-
 * principal share of sockets. Answered on the upgrade with 429, before a socket exists. The
 * principal is the node's own key (`actor:<id>` / `address:<network>`), never request text.
 */
export class SocketLimitError extends RealtimeError {
  constructor(args: { principal: string; limit: number }) {
    // An anonymous network's cap is 8 x `maxSocketsPerActor` (`principal-sockets.ts`), so the
    // value to set is derived from the actor cap either way, never the limit this socket hit.
    const network = args.principal.startsWith('address:');
    const perActor = network ? Math.ceil(args.limit / 8) : args.limit;
    super({
      code: 'X_SOCKET_LIMIT',
      cause: `${args.principal} already holds ${args.limit} sockets on this sync node — the per-principal cap${network ? ' (an anonymous network gets 8 x realtime.maxSocketsPerActor)' : ''}`,
      fix: `defineConfig({ realtime: { maxSocketsPerActor: ${perActor * 2} } })   # in app.config.ts — or maxSocketsPerActor on syncNode({…}) where a host builds its own; or close other tabs of this app`,
    });
  }
}

/**
 * A browser page on another origin asked for a socket. No CORS applies to a websocket and the
 * session cookie rides it, so admitting the upgrade would open a socket AS the visitor for a page
 * that is not this app — cross-site websocket hijacking. Decided before `authenticate` and before
 * the accept budget, so a hostile page costs neither.
 */
export class SocketOriginRefusedError extends RealtimeError {
  constructor(args: { reason: string; asked: string | null; admitted: readonly string[] }) {
    // The asking origin is a request header: it travels only as the origin a URL parser read out
    // of it AND only when the shell screen carries it verbatim, so neither the cause nor the
    // pasted `export` can hold anything the client wrote beyond a scheme, a host and a port.
    const parsed = URL.parse(args.asked ?? '')?.origin;
    const asked = isFixShellSafe(parsed) ? parsed : null;
    const { admitted } = args;
    const list =
      admitted.length === 0
        ? 'only the origin it was reached on (no APP_URL declared)'
        : `only ${admitted.join(', ')}`;
    super({
      code: 'X_SOCKET_ORIGIN_REFUSED',
      cause: `the websocket upgrade was refused: ${args.reason} — asked from ${asked ?? 'an origin that cannot be rendered'}; this node admits ${list}`,
      fix: `export APP_URL=${renderFixShellArg(asked, 'https://www.example.com')}   # on the sync role, and only when that is the origin your pages are served on (or syncNode({ allowedOrigins }))`,
    });
  }
}

/**
 * `authenticate` raised instead of deciding. The same rule the row gate follows: a failure is not a
 * denial, so the client is told to come back rather than told it may not connect — a token service
 * that timed out must not read to a user as "you are signed out", and it must page someone.
 */
export class SocketAuthUnavailableError extends RealtimeError {
  constructor(args: { detail: string }) {
    super({
      code: 'X_SOCKET_AUTH_UNAVAILABLE',
      cause: `authenticate() raised instead of deciding who a connecting socket is: ${args.detail}`,
      fix: 'x doctor --json',
    });
  }
}

/**
 * The shared window read for one live query id blew its deadline.
 *
 * Freeing the slot alone would leave every caller ALREADY joined to that read waiting on a promise
 * nothing will ever settle, so they are TOLD instead — the same answer this file's other
 * non-answering read gives, and the reason `fillWindow` needed no new branch to carry it. The read
 * itself is not cancellable from here and this does not pretend to have stopped it.
 */
export class WindowReadTimeoutError extends RealtimeError {
  constructor(args: { qid: string; afterMs: number }) {
    super({
      code: 'X_TIMEOUT',
      cause: `the shared snapshot read for live query "${args.qid}" did not answer within ${args.afterMs}ms, so the window slot it held was released`,
      fix: 'x doctor --json   # then raise readDeadlineMs on the live query registry, or fix the snapshot read that stopped answering',
    });
  }
}

/**
 * A grant's `refresh()` — the app's token service — did not answer inside its deadline. The grant
 * is NOT renewed and NOT revoked: it stays expired and the next re-auth pass asks again. What the
 * deadline buys is the rest of the pass, which one call that never settles used to park forever.
 */
export class GrantRefreshTimeoutError extends RealtimeError {
  constructor(args: { socketId: string; afterMs: number }) {
    super({
      code: 'X_TIMEOUT',
      cause: `refresh() for the grant of socket ${args.socketId} did not answer within ${args.afterMs}ms, so the re-auth pass moved on; the grant stays expired and is asked again on the next pass`,
      fix: 'x doctor --json',
    });
  }
}

/** A renewed socket's seats were not all re-decided: app code asked about one never answered. */
export class GrantDecisionTimeoutError extends RealtimeError {
  constructor(args: { socketId: string; afterMs: number }) {
    super({
      code: 'X_TIMEOUT',
      cause: `socket ${args.socketId} was closed: its grant was renewed, and re-deciding one of its channels or live queries did not answer within ${args.afterMs}ms`,
      fix: "outbound({ url, vendor, dial: 'public', deadlineMs: 5_000 })   # the call inside the channel's row: loader that hangs — or give it any other deadline under this one",
    });
  }
}
