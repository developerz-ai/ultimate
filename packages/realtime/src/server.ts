// The SERVER half of the public API: the bus, the Postgres replication path, the sync node and the
// live-query registry it fans out through.
//
// Split from `index.ts` because `nats` require()s `stream/web` and the WAL decoder is a Postgres
// client — one barrel carrying both made the browser island realtime promises unbuildable. Every
// name here has exactly one home; the shared vocabulary (the wire, the errors, `LiveRow`, the
// backoff) stays on `@ultimat3/realtime`.

// The server-only codes' titles (`sideEffects`): a process that loads this barrel titles them,
// whichever class it constructs first.
import './error-titles-server';

export { type AdvisoryLock, type MemoryAdvisoryLock, memoryAdvisoryLock } from './advisory-lock';
export {
  APP_SUBJECT_ROOT,
  BUS_APP_HEADER,
  busNamespace,
  scopedSubject,
  unscopedSubject,
} from './bus-subject';
// ---- the retained change window one node fans out from ------------------------------------------
export {
  type ChangeBufferOptions,
  DEFAULT_MAX_BUFFER_BYTES,
  DEFAULT_MAX_BUFFER_BYTES_PER_QUERY,
  RingChangeBuffer,
} from './change-buffer';
// ---- tier 2: live queries ----------------------------------------------------------------------
export {
  type ChangeEvent,
  type ChangeFeed,
  type ChangeFeedStartOptions,
  type ChangeOp,
  formatLsn,
  type MemoryChangeFeed,
  type MemoryChangeFeedOptions,
  memoryChangeFeed,
  type PostgresChangeFeed,
  type PostgresChangeFeedOptions,
  postgresChangeFeed,
} from './changefeed';
export {
  type ChangeFeedSelection,
  DEFAULT_REPLICATION_PUBLICATION,
  DEFAULT_REPLICATION_SLOT,
  REPLICATION_ENV_KEYS,
  type ReplicationEnvironment,
  replicatorLockKey,
  type SelectChangeFeedOptions,
  selectChangeFeed,
} from './changefeed-env';
// ---- tier 1: channels + presence ---------------------------------------------------------------
export { ChannelHub, type ChannelHubOptions } from './channel';
export { DEFAULT_MAX_TOPICS_PER_NODE } from './channel-bridge';
export { type ChannelDescription, describeChannels } from './channel-describe';
export { DEFAULT_MAX_TOPICS_PER_ACTOR } from './channel-principal-topics';
// What a job or an action publishes an event with: the process's own bus, no hub needed.
// Its installer is the boot's, on `./adapter` (`adapter.ts`), never here.
export { captureChannelPosition, publishChannelEvent } from './channel-publish';
// What server code waits on an event with — the same bus and subject, any process's publish.
export {
  type ChannelEventSubscription,
  type NextChannelEventOptions,
  nextChannelEvent,
  subscribeChannelEvents,
} from './channel-subscribe';
// A resume's cursor as the node judged it; the signer itself is the registry's, never an export.
export type { CursorDistrusted, CursorTrustOptions } from './cursor-sign';
export {
  type AgentDial,
  type AgentSocket,
  type DeviceAgent,
  type DeviceAgentOptions,
  deviceAgent,
} from './device-agent';
export {
  DeviceFrameTooLargeError,
  DeviceOfflineError,
  DeviceRequestTimeoutError,
  DeviceWireVersionError,
} from './device-errors';
export {
  DEVICE_NODE_LOST,
  type DeviceCloseHandler,
  type DeviceInfo,
  type DeviceOpenHandler,
} from './device-hooks';
export {
  DEVICE_FRAME_QUEUE_MAX,
  DEVICE_REQUESTS_OUTSTANDING_MAX,
  type DeviceFrameHandler,
  type DeviceWs,
} from './device-host';
export {
  beginDeviceSocketGeneration,
  DEFAULT_DEVICE_HEARTBEAT_MS,
  DEFAULT_DEVICE_REQUEST_DEADLINE_MS,
  DEFAULT_DEVICE_SOCKETS_PER_ACTOR,
  DEVICE_AUTH_DEADLINE_MS,
  DEVICE_DISCONNECT_DEADLINE_MS,
  DEVICE_MAX_PENDING_UPGRADES,
  type DeviceAttachment,
  type DeviceAttachOptions,
  type DeviceRequestOptions,
  type DeviceSocket,
  type DeviceSocketOptions,
  declaredDeviceSockets,
  deviceSocket,
  forgetDeviceSockets,
} from './device-socket';
export type {
  DeviceGrant,
  DeviceTokenResolver,
  DeviceUpgradeFacts,
  DeviceUpgradeTarget,
  DeviceWsData,
} from './device-upgrade';
export {
  DEVICE_CLOSE_REASON_MAX_BYTES,
  DEVICE_FRAME_MAX_BYTES,
  DEVICE_WIRE_VERSION,
} from './device-wire';
export { RealtimeTopologyError } from './errors';
export {
  InProcessTransport,
  type InProcessTransportOptions,
  subjectMatches,
  type Transport,
  type TransportHandler,
  type TransportSet,
  type TransportSetEntry,
  type TransportSubscription,
} from './fanout';
export type {
  LiveQueryDefinition,
  LiveSubscription,
  PreparedWindow,
  SnapshotResult,
} from './live-contract';
export { type LiveDefinitionOptions, liveQueryDefinition } from './live-definition';
export {
  DEFAULT_MAX_ENTRIES,
  DEFAULT_MAX_LANE_DEPTH,
  LiveQueryRegistry,
  type LiveQueryRegistryOptions,
} from './live-query';
export {
  type LiveReplicator,
  type LiveReplicatorOptions,
  startLiveReplicator,
} from './live-replicator';
export {
  applyToWindow,
  type BridgeResult,
  bridgeChange,
  canAffect,
  type IncrementalMatcher,
  matcherFor,
  NO_CHANGE,
  type SubscriptionShape,
  toBridgeResult,
} from './matcher-bridge';
// ---- the production bus -------------------------------------------------------------------------
export {
  DEFAULT_NATS_PORT,
  DEFAULT_REQUEST_TIMEOUT_MS,
  type NatsClient,
  type NatsClientOptions,
  type NatsConnect,
  type NatsHeaders,
  type NatsMessage,
  type NatsMessageHandler,
  type NatsRequestManyOptions,
  type NatsRequestOptions,
  type NatsSubscription,
  type NatsTarget,
  parseNatsUrl,
} from './nats-client';
export { FakeNatsBroker, type FakeNatsOptions, fakeNatsConnect } from './nats-fake';
export {
  assertBucket,
  assertServerVersion,
  type JsError,
  type KvRecord,
  kvGet,
  kvLast,
  kvWrite,
} from './nats-jetstream';
export { decodeToken, encodeToken, NatsKvSet, type NatsKvSetOptions } from './nats-kv';
export { ensureKvBucket } from './nats-kv-bucket';
export { openNatsClient } from './nats-open';
export { NatsTransport, type NatsTransportOptions } from './nats-transport';
export {
  type PostgresAdvisoryLock,
  type PostgresAdvisoryLockOptions,
  postgresAdvisoryLock,
} from './pg-advisory-lock';
// ---- the postgres replication path ------------------------------------------------------------
export { entityRow } from './pg-entity-row';
export { paramsChannelTables } from './pg-identity-tables';
export { CHANNEL_IDENTITY_EVENT } from './pg-preflight';
export {
  changeLsn,
  commitPositionOf,
  type ReplicationStreamStats,
} from './pg-replication';
export { bunPgStream, type PgTarget, parsePgUrl, type SslMode } from './pg-socket';
export { answersWeakAuth } from './pg-tls';
// The value domain a WAL tuple lands in. Public because it is `PgOutputMessage`'s and
// `entityRow`'s: a caller naming either type has to be able to name what is inside one.
export type { PhysicalRow, PhysicalValue } from './pg-values';
export type { PgStream } from './pg-wire';
export type {
  PgColumn,
  PgOutputMessage,
  PgRelation,
} from './pgoutput';
export { authorizeWithPolicy, type GateOptions, visibleWithPolicy } from './policy-gate';
export {
  DEFAULT_MAX_PRESENCE_MEMBERS,
  PRESENCE_KEY_PREFIX,
  PRESENCE_SWEEP_PREFIX,
  type PresenceInput,
  type PresenceOptions,
  PresenceRegistry,
  type PresenceRoster,
  presenceFrame,
} from './presence';
export { ANONYMOUS_SOCKET_MULTIPLIER, DEFAULT_MAX_SOCKETS_PER_ACTOR } from './principal-sockets';
export {
  DEFAULT_READ_DEADLINE_MS,
  type EntryOptions,
  fillWindow,
  type PendingRead,
  type QueryEntry,
  queryEntry,
  refillWindowInLane,
} from './query-window';
// ---- channel records with no replicator: an app's committed rows, published by the app ----------
export {
  type PublishOptions,
  type RecordPublisher,
  type RecordPublisherOptions,
  recordPublisher,
} from './record-publisher';
export {
  CHANGE_SUBJECT_PREFIX,
  changeFeedReplicator,
  normalize,
  type Replicator,
  type ReplicatorOptions,
  type ReplicatorStats,
} from './replicator';
export {
  type ChangeEnvelope,
  type EnvelopeSource,
  encodeEnvelope,
  parseChange,
  parseEnvelope,
  SeqGapDetector,
} from './replicator-envelope';
export type { PassHeartbeat } from './replicator-heartbeat';
export {
  CLOSE,
  SocketRegistry,
  type SocketRegistryOptions,
  SyncSocket,
  type SyncSocketOptions,
  type WsLike,
} from './socket';
export {
  DEFAULT_FRAME_BURST,
  DEFAULT_MAX_BUFFERED_BYTES,
  DEFAULT_MAX_FRAMES_PER_SECOND,
} from './socket-defaults';
export { DEFAULT_IDLE_TIMEOUT_MS, idleSweepPeriodMs } from './socket-idle';
export type {
  GateFailed,
  GateStage,
  RowDenied,
  Subscriber,
  SubscriberGateOptions,
} from './subscriber-gate';
export { DEFAULT_MAX_PER_ACTOR, DEFAULT_MAX_PER_SOCKET } from './subscription-book';
export {
  GrantBook,
  type GrantSweepDeps,
  type GrantSweepResult,
  type SyncAuthenticator,
  type SyncGrant,
  sweepGrants,
} from './sync-auth';
export {
  type FrameRouter,
  type FrameRouterOptions,
  frameRouter,
} from './sync-frames';
export {
  type ListenOptions,
  listenSyncNode,
  type SyncListener,
} from './sync-listen';
export {
  DEFAULT_MAX_CONNECTIONS,
  DEFAULT_MAX_FRAME_BYTES,
  DEFAULT_REAUTH_INTERVAL_MS,
  type SyncNode,
  type SyncNodeOptions,
  type SyncWs,
  syncNode,
  type UpgradeTarget,
  type WsData,
} from './sync-node';
// ---- admission and drain: the node's half of the reconnect vocabulary ---------------------------
export {
  AcceptBudget,
  type AcceptBudgetOptions,
  type DrainedSocket,
  type DrainPlanEntry,
  type DrainPlanOptions,
  drainPlan,
  reconnectFrame,
} from './thundering-herd';
export {
  BUS_CONNECT_WAIT_MS,
  type BusUse,
  DEFAULT_PRESENCE_BUCKET,
  DEFAULT_PRESENCE_TTL_MS,
  legacySubjectsFromEnv,
  type SelectTransportOptions,
  selectTransport,
  TRANSPORT_ENV_KEYS,
  type TransportEnvironment,
  type TransportSelection,
} from './transport-env';
