// The refusals a BROWSER can reach — the page store, the hooks, a channel's ref, the socket's wire
// check, the local store.
//
// Apart from `errors.ts` for bytes: that module holds the sync node's refusal classes, which no
// island constructs. The codes and their titles are `error-titles.ts` (the module `package.json`'s
// `sideEffects` names, imported bare by the barrel), so a code constructed here is titled wherever
// the barrel was reached. This module runs nothing at import.

import { renderFixShellArg } from '@ultimat3/core/page';
import { RealtimeError } from './realtime-error';

/**
 * Client and server disagree on the wire format — a version mismatch or a malformed frame.
 * Both are the same class of bug (a peer speaking a shape we do not have), so both get one code.
 */
export class ProtocolVersionError extends RealtimeError {
  constructor(args: { got: unknown; expected: number; detail?: string }) {
    super({
      code: 'X_PROTOCOL_VERSION',
      cause:
        args.detail ??
        `frame protocol version ${String(args.got)} is not the server version ${args.expected}`,
      fix: 'x build && redeploy the client; the sync node sends `update-available` before it drains',
    });
  }
}

/**
 * Subscribe (or an actor change) denied by the topic's policy, or a topic that cannot be spelled.
 * Never leaks the topic's data. Here and not in `errors.ts` because `topic()` raises it in an
 * island's own chunk; the sync node takes the same class through `errors.ts`.
 */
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

/** A rebase could not be resolved: `custom(merge)` returned nothing, or the base row vanished. */
export class RebaseConflictError extends RealtimeError {
  constructor(args: { key: string; entity: string; reason: string }) {
    super({
      code: 'X_REBASE_CONFLICT',
      cause: `mutation ${args.key} on ${args.entity} could not be rebased: ${args.reason}`,
      fix: "conflict: 'server-wins'   # on the mutator — or return a row from custom(merge)",
    });
  }
}

/**
 * A hook ran IN A BROWSER in an island bundle whose bootstrap never called `installRealtime()`,
 * or before the page runtime (`page-runtime.ts`, carried by the page boot) was installed. Per BUNDLE, not per page: every island carries its own copy of solid-js, so the signal factory a
 * hook renders through has to be that island's own — the page-wide store cannot hold one.
 *
 * A server render is deliberately not this error: no DOM means no reactive runtime to install,
 * and the hooks answer the honest server-render state instead.
 */
export class RealtimeUninstalledError extends RealtimeError {
  constructor(args: { hook: string }) {
    super({
      code: 'X_REALTIME_UNINSTALLED',
      cause: `${args.hook}() ran in a browser island whose bundle never called installRealtime(), or on a page whose runtime (@ultimat3/realtime/boot) never loaded`,
      fix: "x build   # the island bootstrap installs it; a hand-built island imports '@ultimat3/realtime/boot' (the page runtime) and calls installRealtime({ signal: createSignal, cleanup: onCleanup }) from '@ultimat3/realtime' before its first render",
    });
  }
}

/** A live hook needed the page's one socket, and nothing told this page where the sync node is. */
export class SyncUnconfiguredError extends RealtimeError {
  constructor(args: { hook: string }) {
    super({
      code: 'X_SYNC_UNCONFIGURED',
      cause: `${args.hook}() needs the page socket, and installRealtime() was given no sync target`,
      fix: "x build   # the island bootstrap passes it; a hand-built island calls installRealtime({ signal: createSignal, cleanup: onCleanup, sync: { url, buildId } }) from '@ultimat3/realtime'",
    });
  }
}

/**
 * A row reached the record store it cannot hold: not an object, or under no key. Dropped and
 * reported, never partially merged — a keyless row would overwrite another record.
 */
export class RecordRejectedError extends RealtimeError {
  constructor(args: { type: string; reason: string }) {
    super({
      code: 'X_RECORD_REJECTED',
      cause: `a ${args.type === '' ? 'record' : `"${args.type}" record`} was rejected by the page's record store: ${args.reason}`,
      fix: `x entities show ${renderFixShellArg(args.type, '<entity>')} --json   # the primary key every row of it must carry; return whole rows from the handler that built this one`,
    });
  }
}

/**
 * IndexedDB would not open (a private window, storage disabled), so the page keeps records and its
 * outbox in memory. A WARNING, never thrown: a page must not break because it cannot remember, so
 * `openLocalStore` hands this to its `warn` once and carries on.
 */
export class LocalStoreUnavailableError extends RealtimeError {
  constructor(args: { reason: string }) {
    super({
      code: 'X_LOCAL_STORE_UNAVAILABLE',
      cause: `the page's durable store could not open (${args.reason}), so records and queued writes live in memory and are lost on reload`,
      fix: 'nothing to do in the app — allow site storage in the browser (a private window blocks it) and reload',
    });
  }
}

/**
 * A write reached a queue whose principal is gone: the page signed out, or in as someone else,
 * while the write was being queued. It is not stored and never sent — a write issued under one
 * session must not leave under the next — and it is RAISED, because a user's write dropped in
 * silence is a loss nobody is told about. `name` is the mutator's registered name; the write's
 * idempotency key is deliberately not rendered.
 */
export class OfflineQueueAbandonedError extends RealtimeError {
  constructor(args: { name: string }) {
    super({
      code: 'X_OFFLINE_QUEUE_ABANDONED',
      cause: `the write "${args.name}" was queued after its page changed principal, so it was not stored and will not be sent — call the mutation again under the current session`,
      fix: 'x errors explain X_OFFLINE_QUEUE_ABANDONED --json',
    });
  }
}

/**
 * A write made while the outbox already holds its `maxQueued` unsent writes. REFUSED to the caller
 * that made it, never made room for: dropping a queued write would lose an intent the user was
 * shown as saved. A key already queued is no new write and is never refused.
 */
export class OfflineQueueFullError extends RealtimeError {
  constructor(args: { name: string; maxQueued: number }) {
    super({
      code: 'X_OFFLINE_QUEUE_FULL',
      cause: `the write "${args.name}" was refused: the offline queue already holds ${args.maxQueued} unsent writes (maxQueued), and none is dropped to make room — call the mutation again once the page is back online`,
      fix: 'OfflineQueue.open(store, { maxQueued })   # raise the ceiling, or let the page reconnect so the queue drains',
    });
  }
}

/**
 * Something that can only mean "talk to the socket" ran on the server client — a mutation, a
 * publish, a topic subscription, a dial. There is no socket during a server render and there never
 * will be one: the document is built and sent, and the browser opens the connection.
 *
 * A refusal rather than a silent no-op, because both alternatives are worse. Queueing it would
 * hold one process-wide queue on behalf of whichever request happened to render, and dropping it
 * would make a write that never happened look like one that did.
 */
export class ServerRenderLiveError extends RealtimeError {
  constructor(args: { operation: string }) {
    super({
      code: 'X_LIVE_SERVER_RENDER',
      cause: `${args.operation} ran during a server render, where this app has no live socket`,
      fix: 'x g island <route-dir> --at <route-dir>   # move the call into it: import from its mount(), declare island({ src })',
    });
  }
}

/** A resume cursor cannot be honoured and no snapshot path was supplied. */
export class CursorStaleError extends RealtimeError {
  constructor(args: { qid: string; lsn: string; reason: string }) {
    super({
      code: 'X_CURSOR_STALE',
      cause: `cursor for query ${args.qid} at lsn ${args.lsn} cannot be resumed: ${args.reason}`,
      fix: 'resumeFrom(cursor, { source, snapshot })   # so the fallback path can re-snapshot instead of failing',
    });
  }
}

/**
 * A write to an action pinned at a `:param` template (`http: { path: '/orders/:id/refund' }`) whose
 * input could not fill it: no URL exists to send it to, so it is refused before anything is sent
 * or queued. `name` and `path` are the mutator's declared strings; the input is not rendered.
 */
export class MutationPathUnfilledError extends RealtimeError {
  constructor(args: { name: string; path: string; param: string; reason: string }) {
    super({
      code: 'X_MUTATION_PATH_UNFILLED',
      cause: `the write "${args.name}" is pinned at ${args.path}, and its :${args.param} ${args.reason} — it was not sent; the input must carry the URL's :${args.param} as a non-empty string`,
      fix: `mutate({ ${args.param}: '<value>', ... })`,
    });
  }
}
