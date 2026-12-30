// @ultimat3/realtime's PAGE codes and their TITLES — every code a browser can raise or receive on
// the wire — registered at import. Server-only codes are `error-titles-server.ts`.
//
// Listed in `sideEffects`, so `errors.ts` (the sync node's refusal classes) is unlisted and no
// hook's chunk carries it (`page-errors-bundle.test.ts`): measured on Bun 1.4.2, −1,081 B on
// `feed`, −1,051 B on `likes-badge`, −1,047 B on `run-console`, every title still registered.
// Imported bare by `index.ts` (a page rebuilds a node's refusal by code in `refusalError`, and
// `page-errors.ts` constructs codes from here without importing it) and by `errors.ts`, so
// constructing a server refusal registers too.
//
// The whole table stays in the browser ON PURPOSE, including codes a server throws. A refusal that
// arrives over the socket carries only a code and NO title: `client-frames.ts`' `refusalError`
// rebuilds a bare `UltimateError` by code, and `sync-protocol.ts`' `toWireError` sends code, cause
// and fix without one. So a code a browser can RECEIVE needs its title here even when no page module
// constructs it — the same reason `X_INPUT_INVALID` is kept in `action/src/error-titles.ts` (#1891).
// `X_TOPIC_FORBIDDEN` is one of these: a denied subscribe arrives as a socket ack refusal, so its
// title and registration stay put. Never trim this list to the codes a page constructs.

// From `/page`, never core's barrel: this module is in every island chunk that reaches realtime,
// and the barrel's own anchors are core's and schema's titles tables — 4,571 B minified of titles
// no realtime island reads (`page-errors-bundle.test.ts`). The registry is one module either way.
import { registerErrorCodes } from '@ultimat3/core/page';

/** Codes this package owns that a page can raise or receive; the rest are `error-titles-server.ts`'s. */
export const REALTIME_PAGE_OWNED_ERROR_CODES = [
  'X_TOPIC_FORBIDDEN',
  'X_SUBSCRIPTION_LIMIT',
  'X_SUBSCRIPTION_ID_TAKEN',
  'X_FRAME_RATE_LIMIT',
  'X_PROTOCOL_VERSION',
  'X_CURSOR_STALE',
  'X_REBASE_CONFLICT',
  'X_TRANSPORT_UNAVAILABLE',
  'X_TRANSPORT_PROTOCOL',
  'X_PRESENCE_TTL_EXCEEDED',
  // Retired in 21.0.0 and never thrown since — kept registered, because a shipped code is
  // forever: a log line from an older build still resolves through `x errors explain`.
  'X_LIVE_CLIENT_MISSING',
  'X_QUERY_NOT_SUBSCRIBABLE',
  'X_REALTIME_UNINSTALLED',
  'X_SYNC_UNCONFIGURED',
  'X_RECORD_REJECTED',
  'X_CHANNEL_DECLARATION_INVALID',
  'X_LOCAL_STORE_UNAVAILABLE',
  'X_LIVE_SERVER_RENDER',
  'X_LIVE_ROW_UNIDENTIFIED',
  'X_LIVE_QUERY_UNKNOWN',
  'X_SOCKET_UNAUTHENTICATED',
  'X_SOCKET_AUTH_UNAVAILABLE',
  'X_SOCKET_ORIGIN_REFUSED',
  'X_OFFLINE_QUEUE_ABANDONED',
  'X_SOCKET_LIMIT',
  'X_MUTATION_PATH_UNFILLED',
  'X_DEVICE_OFFLINE',
  'X_DEVICE_REQUEST_TIMEOUT',
  'X_DEVICE_FRAME_TOO_LARGE',
  'X_CHANNEL_CATCHUP_POLICY_MISMATCH',
  'X_OFFLINE_QUEUE_FULL',
] as const;

export type RealtimePageErrorCode = (typeof REALTIME_PAGE_OWNED_ERROR_CODES)[number];

export const REALTIME_PAGE_ERROR_TITLES: Readonly<Record<RealtimePageErrorCode, string>> = {
  X_TOPIC_FORBIDDEN: 'the actor may not subscribe to this topic',
  X_SUBSCRIPTION_LIMIT: 'socket, actor, tenant or node hit its subscription cap',
  X_SUBSCRIPTION_ID_TAKEN: 'a subscribe frame reused a sid this socket already holds',
  X_FRAME_RATE_LIMIT: 'one socket sent frames faster than this node will route them',
  X_PROTOCOL_VERSION: 'client and sync node disagree on the wire protocol',
  X_CURSOR_STALE: 'the resume LSN is outside the change buffer',
  X_REBASE_CONFLICT: 'a local mutation could not be rebased',
  X_TRANSPORT_UNAVAILABLE: 'the fanout bus is unreachable',
  X_TRANSPORT_PROTOCOL: 'the bus does not speak the protocol this build speaks',
  X_PRESENCE_TTL_EXCEEDED: 'the requested TTL exceeds the backing store limit',
  X_LIVE_CLIENT_MISSING:
    'retired in 21.0.0 (no LiveClient to register; see X_REALTIME_UNINSTALLED): a realtime hook ran in a browser with no LiveClient registered',
  X_QUERY_NOT_SUBSCRIBABLE:
    'retired in 21.0.0 (liveHookFor was deleted; useQuery reads any query): a hook was bound to a query that is not declared live',
  X_REALTIME_UNINSTALLED: 'a realtime hook ran in an island bundle that never installed realtime',
  X_SYNC_UNCONFIGURED: 'a live hook needed the page socket and no sync target was configured',
  X_RECORD_REJECTED: 'a row reached the record store in a shape it cannot hold',
  X_CHANNEL_DECLARATION_INVALID: 'a channel() declaration cannot route its rows',
  X_LOCAL_STORE_UNAVAILABLE: "the page's durable store could not open",
  X_LIVE_SERVER_RENDER: 'a browser-only live operation ran during a server render',
  X_LIVE_ROW_UNIDENTIFIED: 'a live query returned a row with no id',
  X_LIVE_QUERY_UNKNOWN: 'no live query is registered under the name a subscribe frame asked for',
  X_SOCKET_UNAUTHENTICATED: 'the sync upgrade carried no credential this app accepts',
  X_SOCKET_AUTH_UNAVAILABLE: 'the sync node could not decide who a connecting socket is',
  X_SOCKET_ORIGIN_REFUSED: 'the websocket upgrade came from another origin',
  X_OFFLINE_QUEUE_ABANDONED: 'a write was queued after its page changed principal',
  X_SOCKET_LIMIT: 'one principal holds too many sockets on this node',
  X_MUTATION_PATH_UNFILLED: "a pinned action's :param had no value in the write's input",
  X_DEVICE_OFFLINE: 'no socket is open for the device a request addressed',
  X_DEVICE_REQUEST_TIMEOUT: 'a device did not answer a request before its deadline',
  X_DEVICE_FRAME_TOO_LARGE: 'a device socket frame is over the framework frame limit',
  X_CHANNEL_CATCHUP_POLICY_MISMATCH: "a channel's catch-up read decides with another policy",
  X_OFFLINE_QUEUE_FULL: 'the offline queue is full',
};

// One unconditional call, so a second package claiming one of realtime's codes throws
// X_ERROR_CODE_DUPLICATE instead of losing silently to whichever module imported first.
registerErrorCodes(
  Object.fromEntries(
    Object.entries(REALTIME_PAGE_ERROR_TITLES).map(([code, title]) => [code, { title }]),
  ),
  { owner: 'framework' },
);
