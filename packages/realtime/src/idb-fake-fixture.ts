/**
 * An in-memory IndexedDB with exactly the surface `local-store-idb.ts` uses — open with an upgrade,
 * one transaction over named stores, `put` / `delete` / `getAll` / `getAllKeys` — and IndexedDB's
 * own asynchrony: every request answers on a later microtask and a transaction completes after its
 * last request.
 *
 * Bun ships no IndexedDB, and no dependency is worth a test seam. Values are structured-cloned in
 * and out, as the real one does. `reloaded()` is the disk a page reloaded NOW would open: only
 * transactions that COMPLETED — one still running is lost with the page.
 */

import type { IdbDatabaseLike, IdbFactoryLike, IdbRequestLike, IdbStoreLike } from './idb-types';

type Tables = Map<string, Map<string, unknown>>;
/** One database: what requests read and write (`tables`), and what has COMMITTED (`durable`). */
interface Disk {
  version: number;
  readonly tables: Tables;
  readonly durable: Tables;
}

/** One connection `open` handed out, and whether its holder closed it. */
export type FakeIdbConnection = IdbDatabaseLike & { readonly closed: boolean };

/** The factory, plus the disk a reload at this instant would find. */
export interface FakeIdb extends IdbFactoryLike {
  /** A NEW factory over a copy of every committed transaction — what a page reloaded now opens. */
  reloaded(): FakeIdb;
  /** Every connection opened, in order — closed ones included. */
  readonly connections: readonly FakeIdbConnection[];
  /** Another tab opening a newer version: `versionchange` on every connection still open. */
  versionChange(): void;
}

export interface FakeIdbOptions {
  /** `open` fails, as it does in a private window or with storage blocked. */
  readonly blocked?: boolean;
  /**
   * Every write ABORTS its transaction, as a quota refusal does: `abort` fires and nothing else —
   * no `complete`, no transaction `error` event. Read at write time, so a test can flip it.
   */
  quotaExceeded?: boolean;
  /**
   * The open's upgrade is held off by another tab's connection: `blocked` fires first, and the
   * upgrade and `success` follow only once this resolves — the other tab closing.
   */
  readonly blockedUntil?: Promise<void>;
}

/** A fresh, empty database server. Share one instance to simulate a reload over the same disk. */
export function fakeIndexedDb(options: FakeIdbOptions = {}): FakeIdb {
  return factoryOver(new Map(), options);
}

function factoryOver(databases: Map<string, Disk>, options: FakeIdbOptions): FakeIdb {
  const connections: FakeIdbConnection[] = [];
  const opened = (name: string, version: number, request: PendingRequest<IdbDatabaseLike>) => {
    const known = databases.get(name) ?? { version: 0, tables: new Map(), durable: new Map() };
    databases.set(name, known);
    const db = database(known, options);
    connections.push(db);
    request.result = db;
    if (known.version < version) {
      known.version = version;
      request.onupgradeneeded?.();
    }
    request.onsuccess?.();
  };
  return {
    connections,
    versionChange(): void {
      for (const db of connections) if (!db.closed) db.onversionchange?.();
    },
    open(name: string, version: number): IdbRequestLike<IdbDatabaseLike> {
      const request = pendingRequest<IdbDatabaseLike>();
      queueMicrotask(() => {
        if (options.blocked === true) {
          request.fail(new DOMException('The operation is insecure.', 'SecurityError'));
          return;
        }
        const holder = options.blockedUntil;
        if (holder === undefined) return opened(name, version, request);
        request.onblocked?.();
        void holder.then(() => opened(name, version, request));
      });
      return request;
    },
    reloaded(): FakeIdb {
      const copy = new Map<string, Disk>();
      for (const [name, disk] of databases) {
        const durable = structuredClone(disk.durable);
        copy.set(name, { version: disk.version, tables: structuredClone(durable), durable });
      }
      return factoryOver(copy, options);
    },
  };
}

function database(disk: Disk, options: FakeIdbOptions): FakeIdbConnection {
  const tables = disk.tables;
  let closed = false;
  return {
    onversionchange: null,
    get closed(): boolean {
      return closed;
    },
    close: (): void => {
      closed = true;
    },
    objectStoreNames: { contains: (name: string): boolean => tables.has(name) },
    // An upgrade's version change commits with the open itself.
    createObjectStore: (name: string): void => {
      tables.set(name, new Map());
      disk.durable.set(name, new Map());
    },
    transaction(names: string | readonly string[]) {
      if (closed) {
        throw new DOMException('The database connection is closing.', 'InvalidStateError');
      }
      let open = 0;
      let failed = false;
      /** This transaction's writes, replayed onto the durable copy when — and only if — it completes. */
      const writes: ((durable: Tables) => void)[] = [];
      const tx = {
        oncomplete: null as (() => void) | null,
        onerror: null as (() => void) | null,
        onabort: null as (() => void) | null,
        error: null as unknown,
        objectStore: (name: string): IdbStoreLike => store(name),
      };
      const abort = (): void => {
        if (failed) return;
        failed = true;
        tx.error = new DOMException('The quota has been exceeded.', 'QuotaExceededError');
        queueMicrotask(() => tx.onabort?.());
      };
      const settleLater = (): void => {
        queueMicrotask(() => {
          if (open > 0 || failed) return;
          for (const write of writes.splice(0)) write(disk.durable);
          tx.oncomplete?.();
        });
      };
      const run = <T>(work: () => T): IdbRequestLike<T> => {
        const request = pendingRequest<T>();
        open += 1;
        queueMicrotask(() => {
          open -= 1;
          request.result = work();
          request.onsuccess?.();
          settleLater();
        });
        return request;
      };
      const store = (name: string): IdbStoreLike => {
        const allowed = typeof names === 'string' ? [names] : names;
        const table = tables.get(name);
        if (!allowed.includes(name) || table === undefined) {
          throw new DOMException(`no object store ${name}`, 'NotFoundError');
        }
        const sorted = (): [string, unknown][] =>
          [...table].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
        return {
          get: (key) => run(() => structuredClone(table.get(key))),
          put: (value, key) =>
            run(() => {
              if (options.quotaExceeded === true) {
                abort();
                return;
              }
              table.set(key, structuredClone(value));
              const kept = structuredClone(value);
              writes.push((durable) => durable.get(name)?.set(key, kept));
            }),
          delete: (key) =>
            run(() => {
              table.delete(key);
              writes.push((durable) => void durable.get(name)?.delete(key));
            }),
          getAll: () => run(() => sorted().map(([, value]) => structuredClone(value))),
          getAllKeys: () => run(() => sorted().map(([key]) => key)),
        };
      };
      settleLater();
      return tx;
    },
  };
}

type PendingRequest<T> = IdbRequestLike<T> & { fail(error: unknown): void };

function pendingRequest<T>(): PendingRequest<T> {
  const request: PendingRequest<T> = {
    result: undefined as T,
    error: null,
    onsuccess: null,
    onerror: null,
    onupgradeneeded: null,
    onblocked: null,
    fail(error: unknown): void {
      request.error = error;
      request.onerror?.();
    },
  };
  return request;
}
