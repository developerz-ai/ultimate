// Realtime's error codes render the same string in the terminal, the browser overlay and
// `--json` — the title registered here is that string's first line. This also guards the
// `RealtimeErrorCode` refactor from a bare union to an array-derived type: the member set must
// come out exactly as it went in, or a code silently disappears from `x errors explain`.

import { describe, expect, test } from 'bun:test';
import { describeErrorCode, errorDocsUrl, hasErrorCode } from '@ultimat3/core';
import {
  isClientFault,
  isPolicyDenial,
  LiveQueryUnknownError,
  LiveRowUnidentifiedError,
  POLICY_DENIAL_CODES,
  REALTIME_BORROWED_ERROR_CODES,
  REALTIME_CLIENT_FAULT_CODES,
  REALTIME_ERROR_CODES,
  REALTIME_ERROR_TITLES,
  REALTIME_OWNED_ERROR_CODES,
  ReplicatorSlotHeldError,
  SubscriptionLimitError,
  TopicForbiddenError,
} from './errors';
import { toWireError } from './sync-protocol';

const ORIGINAL_MEMBERS = [
  'X_TOPIC_FORBIDDEN',
  'X_SUBSCRIPTION_LIMIT',
  'X_PROTOCOL_VERSION',
  'X_CURSOR_STALE',
  'X_REBASE_CONFLICT',
  'X_TRANSPORT_UNAVAILABLE',
  'X_TRANSPORT_PROTOCOL',
  'X_REPLICATION_PROTOCOL',
  'X_REPLICATION_FAILED',
  'X_NOT_IMPLEMENTED',
];

/** Codes added since the refactor. A shipped code is forever, so this list only ever grows. */
const ADDED_SINCE = [
  'X_LIVE_CLIENT_MISSING',
  'X_REPLICATOR_SLOT_HELD',
  'X_LIVE_ROW_UNIDENTIFIED',
  'X_QUERY_NOT_SUBSCRIBABLE',
  'X_LIVE_QUERY_UNKNOWN',
  'X_SUBSCRIPTION_ID_TAKEN',
  'X_SOCKET_UNAUTHENTICATED',
  'X_SOCKET_AUTH_UNAVAILABLE',
  'X_FRAME_RATE_LIMIT',
  'X_LIVE_REPLICA_IDENTITY',
  'X_LIVE_SERVER_RENDER',
  // Borrowed from core, not owned: the shared window read's deadline is the first thrower.
  'X_TIMEOUT',
  // 21.0.0 (plan 101): the page's one store and one socket.
  'X_REALTIME_UNINSTALLED',
  'X_SYNC_UNCONFIGURED',
  'X_RECORD_REJECTED',
  'X_CHANNEL_DECLARATION_INVALID',
  'X_LOCAL_STORE_UNAVAILABLE',
  // 22.0.0 (plan 101, slice 06 n): a sync node no change can reach, refused at boot.
  'X_REALTIME_TOPOLOGY',
  // 22.1.0: a TLS failure on the replicator's own connection, and a socket from a foreign page.
  'X_REPLICATION_TLS',
  'X_SOCKET_ORIGIN_REFUSED',
  // Plan 101 (2026-10-02), slice 08: a write queued after its page changed principal is refused.
  'X_OFFLINE_QUEUE_ABANDONED',
  // Plan 101 sweep 1c (S7/M3): one principal's sockets on a node, capped at the upgrade.
  'X_SOCKET_LIMIT',
  // 25.0.0 (#682): a replicator and a record publisher carrying one table, the second dropped.
  'X_REALTIME_PRODUCER_CONFLICT',
  // Plan 101 wave 5b: a write whose input cannot fill its action's pinned `:param`.
  'X_MUTATION_PATH_UNFILLED',
  // #995: one connected device addressed from any node — absent, silent, or sent too much.
  'X_DEVICE_OFFLINE',
  'X_DEVICE_REQUEST_TIMEOUT',
  'X_DEVICE_FRAME_TOO_LARGE',
  // Plan 101 R9: a channel's catch-up read must decide with the channel's own policy object.
  'X_CHANNEL_CATCHUP_POLICY_MISMATCH',
  // Plan 101 R3: a slot postgres invalidated, refused; a slot recreated under a resume, resynced.
  'X_REPLICATION_SLOT_INVALIDATED',
  'X_REPLICATION_SLOT_RECREATED',
  // Plan 101 R7: an offline queue at its optional ceiling refuses a new write, never drops one.
  'X_OFFLINE_QUEUE_FULL',
  // Plan 101 (2026-11-27): a device hello at a wire version this agent does not speak.
  'X_DEVICE_WIRE_VERSION',
  // A presence write must fit the backing store's retention ceiling.
  'X_PRESENCE_TTL_EXCEEDED',
];

/** Widened once: these lists are compared against plain strings, not against the literal union. */
const EVERY_CODE: readonly string[] = REALTIME_ERROR_CODES;
const OWNED_CODES: readonly string[] = REALTIME_OWNED_ERROR_CODES;
const BORROWED_CODES: readonly string[] = REALTIME_BORROWED_ERROR_CODES;

describe('REALTIME_ERROR_CODES', () => {
  test('still carries every member RealtimeErrorCode declared as a bare union before', () => {
    for (const code of ORIGINAL_MEMBERS) expect(EVERY_CODE).toContain(code);
  });

  test('is exactly the original members plus the ones added since', () => {
    // Read into a `number` first: `REALTIME_ERROR_CODES` is a readonly tuple, so `.length` is the
    // LITERAL `21` and the matcher would only accept that literal back.
    const declared: number = REALTIME_ERROR_CODES.length;
    expect(declared).toBe(ORIGINAL_MEMBERS.length + ADDED_SINCE.length);
    expect([...EVERY_CODE].sort()).toEqual([...ORIGINAL_MEMBERS, ...ADDED_SINCE].sort());
  });

  test('owned and borrowed are disjoint and together are every code realtime throws', () => {
    const owned = new Set(OWNED_CODES);
    for (const code of BORROWED_CODES) expect(owned.has(code)).toBe(false);
    expect([...EVERY_CODE].sort()).toEqual([...OWNED_CODES, ...BORROWED_CODES].sort());
  });
});

describe('REALTIME_ERROR_TITLES', () => {
  test('titles exactly the codes realtime owns — a borrowed code carries no title here', () => {
    expect(Object.keys(REALTIME_ERROR_TITLES).sort()).toEqual(
      [...REALTIME_OWNED_ERROR_CODES].sort(),
    );
  });

  test('every title is a non-empty string', () => {
    for (const code of REALTIME_OWNED_ERROR_CODES) {
      expect(typeof REALTIME_ERROR_TITLES[code]).toBe('string');
      expect(REALTIME_ERROR_TITLES[code].length).toBeGreaterThan(0);
    }
  });
});

describe('error code registry', () => {
  test('every realtime-owned code is registered with its declared title', () => {
    for (const code of REALTIME_OWNED_ERROR_CODES) {
      expect(hasErrorCode(code)).toBe(true);
      expect(describeErrorCode(code).title).toBe(REALTIME_ERROR_TITLES[code]);
    }
  });

  test('every realtime code documents at the one framework docs url', () => {
    // Core's constant, never a copy of the string: `wiki/` is the only public documentation
    // surface and a code lives there in a TABLE ROW, which has no anchor — so there is one URL
    // for every code and this package restating it would be a second answer that can go stale.
    for (const code of REALTIME_ERROR_CODES) {
      expect(describeErrorCode(code).docs).toBe(errorDocsUrl(code));
    }
  });

  // The registry test above passed the whole time `RealtimeError` was overriding `docs:` with
  // `https://ultimate.dev/errors/<code>`, a host that answers 404 — a registry read cannot see
  // what a CONSTRUCTOR puts on an instance, and the instance is what reaches a client.
  test('a constructed realtime error carries that url too, not a per-code one', () => {
    const errors = [
      new TopicForbiddenError({ topic: 'org.1.feed', actorId: 'u1', reason: 'not a member' }),
      new LiveQueryUnknownError({ name: 'feedd' }),
      new SubscriptionLimitError({ scope: 'socket', id: 's1', limit: 32 }),
    ];
    for (const error of errors) {
      expect(error.docs).toBe(errorDocsUrl(error.code));
      expect(error.docs).not.toMatch(/ultimate\.dev(?![\w-])/);
    }
  });

  test('the wire error a client receives carries it as well', () => {
    // `toWireError` is what a browser sees; a dead link there is the one a user's console shows.
    const wire = toWireError(new LiveQueryUnknownError({ name: 'feedd' }));
    expect(wire.docs).toBe(errorDocsUrl(wire.code));
  });

  test('X_NOT_IMPLEMENTED is borrowed from core, read through the registry not through realtime', () => {
    expect(hasErrorCode('X_NOT_IMPLEMENTED')).toBe(true);
    expect(describeErrorCode('X_NOT_IMPLEMENTED').title).toBe(
      'this driver does not implement the requested feature',
    );
    expect(Object.keys(REALTIME_ERROR_TITLES)).not.toContain('X_NOT_IMPLEMENTED');
  });
});

/**
 * The sync protocol has no status codes, so this set is the only thing standing between an error
 * monitor and every denied subscribe on the internet.
 */
describe('isClientFault', () => {
  test('a denied topic, a cap and a skewed protocol are the client’s, not the node’s', () => {
    expect(
      isClientFault(
        new TopicForbiddenError({ topic: 'org:1', actorId: 'u_1', reason: 'no guard is declared' }),
      ),
    ).toBe(true);
    expect(isClientFault({ code: 'X_SUBSCRIPTION_LIMIT' })).toBe(true);
    expect(isClientFault({ code: 'X_PROTOCOL_VERSION' })).toBe(true);
    // A name this node never registered is the client's typo, not this node's outage.
    expect(isClientFault(new LiveQueryUnknownError({ name: 'liveFed' }))).toBe(true);
    // Borrowed from policy/auth: a surface denial is still the caller's condition.
    expect(isClientFault({ code: 'X_FORBIDDEN' })).toBe(true);
  });

  test('an unreachable bus and an accidental TypeError are this node’s fault', () => {
    expect(isClientFault({ code: 'X_TRANSPORT_UNAVAILABLE' })).toBe(false);
    expect(isClientFault(new TypeError('undefined is not a function'))).toBe(false);
    expect(isClientFault('a string nobody typed')).toBe(false);
  });

  test('every client-fault code is one this package or a sibling actually declares', () => {
    const known = new Set<string>([...REALTIME_ERROR_CODES, 'X_FORBIDDEN', 'X_UNAUTHENTICATED']);
    for (const code of REALTIME_CLIENT_FAULT_CODES) {
      expect(known.has(code), `${code} is in the client-fault set but nothing declares it`).toBe(
        true,
      );
    }
  });
});

/**
 * The narrower question the live gates ask: not "whose fault is this" but "was this a decision at
 * all". A cap and a stale cursor are the client's fault and still not denials — reading one as a
 * denial is how a subscription gets destroyed for a reason nobody chose.
 */
describe('isPolicyDenial', () => {
  test('only the two authz codes are decisions', () => {
    expect(isPolicyDenial({ code: 'X_FORBIDDEN' })).toBe(true);
    expect(isPolicyDenial({ code: 'X_UNAUTHENTICATED' })).toBe(true);
  });

  test('a client fault that is not an authz answer is still not a denial', () => {
    expect(
      isPolicyDenial(
        new TopicForbiddenError({ topic: 'org:1', actorId: 'u_1', reason: 'no guard is declared' }),
      ),
    ).toBe(false);
    expect(isPolicyDenial({ code: 'X_SUBSCRIPTION_LIMIT' })).toBe(false);
    expect(isPolicyDenial({ code: 'X_CURSOR_STALE' })).toBe(false);
  });

  test('a timeout, a TypeError and a bare string never decided anything', () => {
    expect(isPolicyDenial({ code: 'X_DB_TIMEOUT' })).toBe(false);
    expect(isPolicyDenial(new TypeError('undefined is not a function'))).toBe(false);
    expect(isPolicyDenial('a string nobody typed')).toBe(false);
    expect(isPolicyDenial({ code: 42 })).toBe(false);
  });

  test('every denial code is a client fault — the sets are declared together, not copied', () => {
    for (const code of POLICY_DENIAL_CODES) {
      expect(REALTIME_CLIENT_FAULT_CODES.has(code), `${code} must be a client fault`).toBe(true);
    }
  });
});

describe('the refusals with a fixed next step', () => {
  test('X_REPLICATOR_SLOT_HELD names the holder only when one is known, and always the x dev rerun', () => {
    const known = new ReplicatorSlotHeldError({ key: '42', holder: 'pid 7' });
    const unknown = new ReplicatorSlotHeldError({ key: '42' });
    expect(known.cause).toBe(
      'advisory lock 42 is held by pid 7 — one database has exactly one replicator',
    );
    expect(unknown.cause).toBe(
      'advisory lock 42 is held — one database has exactly one replicator',
    );
    expect(unknown.fix.startsWith('x dev --role replicator')).toBe(true);
    expect(unknown.fix).not.toContain('kubectl');
  });
});

describe('LiveRowUnidentifiedError', () => {
  test('a missing id names the projection; a non-text id names its type and a command', () => {
    const missing = new LiveRowUnidentifiedError({ query: 'slugFeed', keys: ['slug'] });
    expect(missing.cause).toContain('no id (columns: slug)');

    const typed = new LiveRowUnidentifiedError({ query: 'feed', keys: ['id'], idType: 'boolean' });
    expect(typed.cause).toContain('whose id is a boolean');
    expect(typed.fix).toBe('x queries show feed --json');
    // A query name is client-reachable data in a command position: it goes through the screen.
    const hostile = new LiveRowUnidentifiedError({ query: '$(id)', keys: [], idType: 'object' });
    expect(hostile.fix).toBe('x queries list --json');
  });
});

describe('OfflineQueueAbandonedError', () => {
  test('names the write, never its key, and carries a runnable fix', async () => {
    const { OfflineQueueAbandonedError } = await import('./errors');
    const refusal = new OfflineQueueAbandonedError({ name: 'likePost' });
    expect(refusal.code).toBe('X_OFFLINE_QUEUE_ABANDONED');
    expect(refusal.cause).toContain('"likePost"');
    expect(refusal.fix).toBe('x errors explain X_OFFLINE_QUEUE_ABANDONED --json');
    expect(hasErrorCode('X_OFFLINE_QUEUE_ABANDONED')).toBe(true);
  });
});
