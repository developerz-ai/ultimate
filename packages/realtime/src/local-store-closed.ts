/**
 * A durable store whose connection the BROWSER may close under an open page: `Clear-Site-Data` from
 * a sign-out in another tab, or a visitor clearing the site's data. From then on the page keeps its
 * records in memory, told once. Never opened again: what was cleared was cleared on purpose, and a
 * new database here would write this page's member back to disk after their sign-out.
 */

import type { LocalStore } from './local-store-idb';

const isClosed = (error: unknown): boolean =>
  error instanceof DOMException && error.name === 'InvalidStateError';

/** `disk` until its connection is closed under it, then `memory()`. `mayFall`: this close was not ours. */
export function survivingStore(
  disk: LocalStore,
  memory: () => LocalStore,
  mayFall: () => boolean,
): LocalStore {
  let store = disk;
  // A closed connection refuses at `transaction()`, before a single write of the call was made.
  const run = async <T>(work: (on: LocalStore) => Promise<T>): Promise<T> => {
    const asked = store;
    try {
      return await work(asked);
    } catch (error) {
      if (asked !== disk || !isClosed(error) || !mayFall()) throw error;
      if (store === disk) store = memory();
      return await work(store);
    }
  };
  return {
    get kind() {
      return store.kind;
    },
    rows: (scope) => run((on) => on.rows(scope)),
    write: (scope, puts, deletes) => run((on) => on.write(scope, puts, deletes)),
    queue: (scope) => run((on) => on.queue(scope)),
    writeQueue: (scope, change) => run((on) => on.writeQueue(scope, change)),
    wipe: (scope) => run((on) => on.wipe(scope)),
    wipeOthers: (keep) => run((on) => on.wipeOthers(keep)),
  };
}
