// One drain at a time per principal's outbox, across the tabs that share it: the Web Lock, and the
// in-page chain that stands in for it. Split from `page-outbox.ts` at its size ceiling.

/** The slice of the Web Locks API a drain needs. */
interface LockManagerLike {
  request<T>(name: string, callback: () => Promise<T>): Promise<T>;
}

/**
 * `work` under the browser's Web Lock named `name`, so two tabs of one user never drain one outbox
 * at once — they would each send the head of the queue. With no `navigator.locks` the same
 * exclusion is kept inside this realm, on a chain held on `globalThis` (every island bundle carries
 * its own copy of this module): tabs cannot be excluded there, but two outboxes in one page can.
 */
export function exclusive<T>(name: string, work: () => Promise<T>): Promise<T> {
  const navigator: unknown = Reflect.get(globalThis, 'navigator');
  const locks: unknown =
    typeof navigator === 'object' && navigator !== null
      ? Reflect.get(navigator, 'locks')
      : undefined;
  if (
    typeof locks === 'object' &&
    locks !== null &&
    typeof Reflect.get(locks, 'request') === 'function'
  ) {
    return (locks as LockManagerLike).request(name, work);
  }
  const host = globalThis as LockHost;
  const chains = host[LOCAL_LOCKS] ?? new Map<string, Promise<unknown>>();
  if (host[LOCAL_LOCKS] === undefined) {
    Object.defineProperty(host, LOCAL_LOCKS, { value: chains, configurable: true });
  }
  const ahead = chains.get(name) ?? Promise.resolve();
  const turn = ahead.then(work, work);
  const tail = turn.then(
    () => undefined,
    () => undefined,
  );
  chains.set(name, tail);
  void tail.then(() => {
    if (chains.get(name) === tail) chains.delete(name);
  });
  return turn;
}

const LOCAL_LOCKS: unique symbol = Symbol.for('ultimate.outbox-locks');
type LockHost = { [LOCAL_LOCKS]?: Map<string, Promise<unknown>> };
