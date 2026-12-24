// The ONE read hook. Live-ness is the query's: a live ref subscribes over the page socket, any other
// is one HTTP read through `@ultimat3/query`'s client — both the page runtime's, never bundled here.
// Either way a list is an ORDER of keys and the rows are the page store's, so a record updated
// anywhere re-renders every list showing it without refetching the list.

import { type AsyncState, isSuperseded, type RecordEnvelope, type Row } from '@ultimat3/core/page';
import type { LiveHandle } from './client-contract';
import type { JsonValue } from './json';
import { installedPage, type PageServices } from './page-store';
import type { QueryPoll } from './query-poll';
import { isServerRender, ownedRelease, signalFor } from './reactivity';
import { keptAnswer } from './record-answer';
import { type RecordStore, recordKey } from './record-store';
import { reportRefusal } from './use-query-report';

/**
 * What a browser may name a query by: its registered name and two facts the server declaration
 * holds. Never the query VALUE — importing one drags its whole read path into the island
 * (measured 698,801 B for the dummy feed). The type has no server field, which is the rule. What it
 * restates, `x verify` holds to the declaration: `X_QUERY_REF_DRIFT`.
 */
export interface QueryRef {
  readonly name: string;
  /** `live: true` on the declaration: rows arrive and move over the page socket. */
  readonly live?: boolean;
  /**
   * The record type (entity name) a NON-live read's rows are. Named, the list is the keys of the
   * answer's `records[type]` — store records any write moves; omitted, or answered with no records
   * envelope, the list holds its rows itself and only a refetch moves them. A live read needs none.
   */
  readonly entity?: string;
}

/** A callable `AsyncState` over the list, plus the two things a caller does to it. */
export type QueryAccessor<R extends object = Row> = (() => AsyncState<readonly R[]>) & {
  /**
   * Read again from the first page, keeping the current rows on screen (`refreshing`). Settles
   * once the answer is on screen or refused — never rejects, so a pull or a button awaits it. A
   * live read settles at once — its socket is its refresh — unless its subscription was refused:
   * that one is asked again, and settles on the node's next answer.
   */
  refetch(): Promise<void>;
  /**
   * The next page, appended — from the cursor the server's last page answered with. A no-op on a
   * live read, on a read with no `first`, and once the server said there is no next page.
   */
  more(): void;
  /** Whether the server's last page said another follows. Reactive, like the accessor itself. */
  hasMore(): boolean;
  release(): void;
  [Symbol.dispose](): void;
};

const PENDING: AsyncState<never> = Object.freeze({ status: 'pending' });
const nothing = (): void => undefined;
const settled = (): Promise<void> => Promise.resolve();

/**
 * `input` is read ONCE, at call time: there is no reactive runtime here to re-run it, and a
 * silently stale subscription is worse than a new call. A changed input is a new `useQuery`.
 */
export interface QueryOptions {
  /** Read in pages of this many rows (`query.page`); `more()` appends the next. Non-live only. */
  readonly first?: number;
  /**
   * `pollEvery(ms)`: re-read (`refetch`) on a timer that a hidden tab and a lost session stop, and
   * `release` ends. The safety read beside an at-most-once channel. A VALUE and not a number, so
   * the timer ships only in an island that polls. Non-live only, by type: a live read has its socket.
   */
  readonly poll?: QueryPoll;
}

/** A live read's options: no `poll`, because the socket is its refresh. */
export type LiveQueryOptions = Omit<QueryOptions, 'poll'> & { readonly poll?: never };

export function useQuery<R extends object = Row>(
  ref: QueryRef & { readonly live: true },
  input: JsonValue,
  options?: LiveQueryOptions,
): QueryAccessor<R>;
export function useQuery<R extends object = Row>(
  ref: QueryRef & { readonly live?: false },
  input: JsonValue,
  options?: QueryOptions,
): QueryAccessor<R>;
/** A ref whose liveness the type does not know may be live, so it takes no `poll` either. */
export function useQuery<R extends object = Row>(
  ref: QueryRef,
  input: JsonValue,
  options?: LiveQueryOptions,
): QueryAccessor<R>;
export function useQuery<R extends object = Row>(
  ref: QueryRef,
  input: JsonValue,
  options: QueryOptions = {},
): QueryAccessor<R> {
  const signal = signalFor('useQuery');
  if (isServerRender()) {
    return Object.assign((): AsyncState<readonly R[]> => PENDING, {
      refetch: settled,
      more: nothing,
      hasMore: () => false,
      release: nothing,
      [Symbol.dispose]: nothing,
    });
  }
  const page = installedPage('useQuery');
  const [version, setVersion] = signal(0);
  // Counted here, never read back off the signal: a read in the bump is a reactive read wherever
  // the bump runs — the component body, for the first load — which Solid 2's development build
  // reports (`STRICT_READ_UNTRACKED`).
  let bumps = 0;
  const bump = (): void => setVersion(++bumps);
  return ref.live === true
    ? liveAccessor<R>(
        page.services.socket('useQuery').subscribeLive<R>(ref, input),
        ref,
        version,
        bump,
      )
    : readAccessor<R>(page.store, page.services.read(ref.name), ref, input, options, version, bump);
}

function liveAccessor<R extends object>(
  handle: LiveHandle<R>,
  ref: QueryRef,
  version: () => number,
  bump: () => void,
): QueryAccessor<R> {
  // Seen once a snapshot landed — read or not — so a drop after it keeps the rows on screen.
  let seen = handle.state() === 'live';
  /** The last answer handed out: the same rows back keep its `data` array (`keptAnswer`). */
  let answer: AsyncState<readonly R[]> | null = null;
  const read = (): AsyncState<readonly R[]> => {
    version();
    const state = handle.state();
    if (state === 'failed') return { status: 'failed', error: handle.error() };
    if (state === 'live') seen = true;
    // Loading, stale or offline: what was shown stays shown, marked busy — never torn down.
    else if (!seen) return PENDING;
    answer = keptAnswer(answer, state === 'live' ? 'ready' : 'refreshing', handle.rows());
    return answer;
  };
  /** Settled by the next move after a retry — the snapshot, or a second refusal. */
  let waiting: (() => void)[] = [];
  const settle = (): void => {
    const done = waiting;
    waiting = [];
    for (const resolve of done) resolve();
  };
  const off = handle.onChange(() => {
    if (handle.state() === 'live') seen = true;
    // Guarded HERE and not in the reporter: the define makes this branch dead, and the module goes.
    if (process.env.NODE_ENV !== 'production' && handle.state() === 'failed') {
      reportRefusal(ref, handle.error());
    }
    bump();
    if (handle.state() !== 'loading') settle();
  });
  // The socket is a live read's refresh — except for a refused subscription on an open socket,
  // which stays refused until the socket reconnects: that one is asked again, here. A second pull
  // while the retry is out waits on the same answer.
  const refetch = (): Promise<void> =>
    waiting.length > 0 || (handle.state() === 'failed' && handle.retry())
      ? new Promise((resolve) => waiting.push(resolve))
      : settled();
  const release = ownedRelease(() => {
    off();
    settle();
    handle.unsubscribe();
  });
  return Object.assign(read, {
    refetch,
    more: nothing,
    hasMore: () => false,
    release,
    [Symbol.dispose]: release,
  });
}

function readAccessor<R extends object>(
  store: RecordStore,
  method: ReturnType<PageServices['read']>,
  ref: QueryRef,
  input: JsonValue,
  options: QueryOptions,
  version: () => number,
  bump: () => void,
): QueryAccessor<R> {
  const type = ref.entity;
  let state: AsyncState<readonly Row[]> = PENDING;
  /** Record keys in answer order when the rows are records; the rows themselves when not. */
  let keys: readonly string[] = [];
  let own: readonly Row[] = [];
  let released = false;
  let generation = 0;
  /** The cursor the server's last page answered with; `null` = no next page (or not paged). */
  let after: string | null = null;
  const off =
    type === undefined
      ? nothing
      : store.subscribe((changed) => {
          if (keys.some((key) => changed.has(recordKey(type, key)))) bump();
        });

  const rows = (): readonly Row[] => {
    if (type === undefined || keys.length === 0) return own;
    const out: Row[] = [];
    for (const key of keys) {
      const row = store.peek(type, key);
      if (row !== undefined) out.push(row);
    }
    return out;
  };

  const hold = (next: readonly string[]): void => {
    if (type === undefined) return;
    store.batch(() => {
      for (const key of next) store.retain(type, key);
      for (const key of keys) store.release(type, key);
    });
  };

  /**
   * Never named `fetch`: it shadowed the platform's in this scope, so a reader took a page read
   * for a network call with no signal.
   *
   * One answer: its rows, and — when the server sent the records envelope — the KEYS of this
   * read's records in answer order: `order[type]` where the server sent one, because an object
   * enumerates integer-like keys ascending; `records[type]`'s own key order where it did not.
   * The browser never derives a key: an answer with no records envelope holds its rows itself.
   */
  const readAnswer = (
    append: boolean,
  ): Promise<{ rows: readonly Row[]; keys: string[] | null; next?: string | null }> => {
    let keysOf: string[] | null = null;
    const onEnvelope = (envelope: RecordEnvelope): void => {
      if (type === undefined) return;
      const records = envelope.records?.[type];
      keysOf = records === undefined ? null : [...(envelope.order?.[type] ?? Object.keys(records))];
    };
    const answered = (rows: readonly Row[]) => ({ rows, keys: keysOf });
    if (options.first === undefined) {
      return (method(input, { onEnvelope }) as Promise<readonly Row[]>).then(answered);
    }
    const controls =
      append && after !== null ? { first: options.first, after } : { first: options.first };
    // The page's cursor travels WITH its rows and is taken only where the rows are: a `more()`
    // a refetch superseded wrote its cursor here, before the generation check discarded its rows.
    // `nextCursor` is `null` exactly when `hasMore` is false (core's `Page`), so it IS the answer.
    return method.page(input, controls, { onEnvelope }).then((page) => ({
      ...answered(page.rows as readonly Row[]),
      next: page.nextCursor,
    }));
  };

  /** Settles when this read's answer is applied or refused — never rejects. */
  const load = (append = false): Promise<void> => {
    const mine = ++generation;
    // A change only from `ready`: the first load runs in the component body, where a signal write
    // is what Solid 2's development build refuses (`REACTIVE_WRITE_IN_OWNED_SCOPE`) — and it
    // changes nothing a reader could see, the state is already pending.
    if (state.status === 'ready') {
      state = { status: 'refreshing', data: rows() };
      bump();
    }
    return readAnswer(append).then(
      (answer) => {
        if (released || mine !== generation) return;
        if (answer.next !== undefined) after = answer.next;
        if (type === undefined || answer.keys === null) {
          // Not records — no type named, or no envelope: the list holds its own rows.
          own = append ? [...own, ...answer.rows] : answer.rows;
          if (!append) {
            hold([]);
            keys = [];
          }
        } else {
          // The transport adopted the envelope's records before this ran; the window is their keys.
          const answered = answer.keys;
          const next = append
            ? [...keys, ...answered.filter((key) => !keys.includes(key))]
            : answered;
          hold(next);
          keys = next;
          if (!append) own = [];
        }
        state = { status: 'ready', data: [] };
        bump();
      },
      (error: unknown) => {
        if (released || mine !== generation) return;
        // The page changed principal under this read: its answer was the previous one's, and the
        // store it would have landed in is already empty. Read again, as the new principal.
        // Returned, so a poll waiting on this read waits on the re-read too.
        if (isSuperseded(error)) return load();
        state = { status: 'failed', error };
        if (process.env.NODE_ENV !== 'production') reportRefusal(ref, error);
        bump();
      },
    );
  };

  void load();
  /**
   * The last answer handed out: a re-read that answered the same rows (a poll, a refetch, a return
   * to the tab) hands back its `data` array, so nothing derived from it runs again.
   */
  let answer: AsyncState<readonly R[]> | null = null;
  const read = (): AsyncState<readonly R[]> => {
    version();
    if (state.status === 'pending' || state.status === 'failed') return state;
    // Rows are typed by the caller's query; the store holds them as JSON rows.
    answer = keptAnswer(answer, state.status, rows() as readonly R[]);
    return answer;
  };
  const refetch = (): Promise<void> => {
    const notifyCursorReset = after !== null && state.status !== 'ready';
    after = null;
    if (notifyCursorReset) bump();
    return load();
  };
  // The poll awaits each read, so a slow answer is never overlapped by the next one.
  // A read that ended `failed` rejects for the poll alone, so `maxMs` backs it off; `load` and
  // `refetch` keep resolving for everyone else.
  const stopPoll = options.poll?.start(() =>
    refetch().then(() => {
      if (state.status === 'failed') throw state.error;
    }),
  );
  const release = ownedRelease(() => {
    released = true;
    stopPoll?.();
    off();
    hold([]);
    keys = [];
  });
  return Object.assign(read, {
    refetch,
    more: () => {
      if (after !== null && state.status === 'ready') void load(true);
    },
    hasMore: () => {
      version();
      return after !== null;
    },
    release,
    [Symbol.dispose]: release,
  });
}
