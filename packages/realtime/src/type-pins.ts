// Compile-time pins for the hook surface. Source, not a `.test.ts`, on purpose: `tsconfig.json`
// excludes `src/**/*.test.ts`, so `tsc -b` never reads a test file and a type-level assertion
// written there can never fail. This module emits nothing anybody imports — a regression is a
// build error, the only enforcement that counts (axiom 3).

import type { AsyncState, Row } from '@ultimat3/core';
import type { LiveHandle, Unsubscribe } from './client-contract';
import type { CursorTrustOptions } from './cursor-sign';
import type { LiveQueryRegistryOptions } from './live-query-options';
import type { LiveReplicatorOptions } from './live-replicator';
import type { RecordPublisherOptions } from './record-publisher';
import type { QueryAccessor, QueryRef } from './use-query';
import type { RecordAccessor, useRecords } from './use-record';

/** Fails to compile when `T` is anything but `true`. The whole mechanism. */
type Assert<T extends true> = T;

type Equals<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

interface FeedRow {
  readonly id: string;
  readonly title: string;
}

/**
 * `useQuery` answers core's `AsyncState` over the caller's own row type — the value `@ultimat3/ui`
 * takes as `state`, with no adapter between them (plan 101, decision 10).
 */
export type _QueryAnswersAsyncState = Assert<
  Equals<ReturnType<QueryAccessor<FeedRow>>, AsyncState<readonly FeedRow[]>>
>;

/** …and `useRecord` the same vocabulary, with `undefined` for a record the server removed. */
export type _RecordAnswersAsyncState = Assert<
  Equals<ReturnType<RecordAccessor<FeedRow>>, AsyncState<FeedRow | undefined>>
>;

/**
 * `useRecords` takes its selection EXPLICITLY — a key list, or `{}` / `{ where, order }` for the
 * whole type. A default turned a call that forgot its keys into "every record of the type".
 */
export type _UseRecordsSelectionRequired = Assert<
  Equals<Parameters<typeof useRecords>['length'], 2>
>;

/**
 * A query ref carries no server field: a `Query` VALUE in an island drags its whole read path into
 * the bundle, so the ref is a name and two declared facts. A `sql` key is refused.
 */
export type _QueryRefHasNoServerHalf = Assert<
  [{ readonly name: string; readonly sql: () => unknown }] extends [Required<QueryRef>]
    ? false
    : true
>;

/** Every handle a caller gets back stays `Disposable`, so `using` releases it on scope exit. */
export type _LiveHandleIsDisposable = Assert<[LiveHandle] extends [Disposable] ? true : false>;
export type _QueryAccessorIsDisposable = Assert<
  [QueryAccessor] extends [Disposable] ? true : false
>;
export type _RecordAccessorIsDisposable = Assert<
  [RecordAccessor<Row>] extends [Disposable] ? true : false
>;
export type _UnsubscribeIsDisposable = Assert<[Unsubscribe] extends [Disposable] ? true : false>;

/**
 * `LiveQueryRegistryOptions` restates the two cursor-trust hooks as members rather than extending
 * `CursorTrustOptions` (its heading is 31.51.0's public API): the registry hands its options to
 * `CursorTrust`, so the two stay one shape or this is a build error.
 */
export type _RegistryOptionsAreCursorTrustOptions = Assert<
  LiveQueryRegistryOptions extends CursorTrustOptions ? true : false
>;
export type _RegistryHooksAreTheTrustHooks = Assert<
  Equals<
    Pick<LiveQueryRegistryOptions, keyof CursorTrustOptions>,
    Pick<CursorTrustOptions, keyof CursorTrustOptions>
  >
>;

/**
 * The tenant is the column the ENTITY declares (`entity(name, { tenant })`), read as
 * `$tenantColumn` by every producer: no producer takes a `tenantColumn` option naming another,
 * and one coming back is a build error here.
 */
export type _ReplicatorTakesNoTenantColumn = Assert<
  'tenantColumn' extends keyof LiveReplicatorOptions ? false : true
>;
export type _PublisherTakesNoTenantColumn = Assert<
  'tenantColumn' extends keyof RecordPublisherOptions ? false : true
>;
