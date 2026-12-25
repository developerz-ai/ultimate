// `@ultimat3/realtime/boot-reader` — the page's boot in an app no island of which reads the outbox:
// `boot.ts` without the queue, its delivery and its verdicts. Nothing on such a page can queue a
// write, but an earlier build of the app may have, on this browser's disk. That write is still
// owed to the person who made it, so the page looks, and fetches the boot with the outbox for it.
//
// And the build can be wrong about "nothing": a script it never saw may use a hook. So whoever looks
// for the page's outbox has it fetched too, when its hook is made and not when it first writes.

import { CLIENT_OUTBOX_SRC_ATTRIBUTE } from '@ultimat3/core/page';
import { pageLocalStore, scopeKey } from './local-store-idb';
import { isUnsettled } from './offline-queue-order';
import { knownOffline, OUTBOX_KEY, seatedOutbox } from './outbox-slot';
import { type Principal, startBoot } from './page-boot';

/** Asks once per page load, and only for a write still to send: a refused one has no page to show it. */
async function askForWhatWasLeft(who: Principal, fetchOutbox: () => void): Promise<void> {
  const scope = scopeKey(who);
  if (scope === undefined) return;
  try {
    const queue = await (await pageLocalStore()).queue(scope);
    if (queue?.mutations.some(isUnsettled) === true) fetchOutbox();
  } catch (error) {
    // A disk that will not answer keeps what it holds: the next page load asks again.
    console.error(error);
  }
}

/** `booted` does not wait for the look at the disk: nothing on the page shows what it finds. */
export function bootReader(
  fetchOutbox: () => void,
  scope?: { readonly principal: Principal },
): Promise<void> {
  let asked = false;
  const fetchOnce = (): void => {
    if (asked) return;
    asked = true;
    fetchOutbox();
  };
  if (seatedOutbox() === undefined) {
    Object.defineProperty(globalThis, OUTBOX_KEY, {
      configurable: true, // `pageOutbox()` puts the real one in its place
      get(): undefined {
        fetchOnce();
      },
    });
  }
  return startBoot((_kept, principal) => {
    void askForWhatWasLeft(principal(), fetchOnce);
  }, scope);
}

/** Adds the script at `src`. Offline, or when it does not arrive, that waits for the network. */
export function outboxFetcher(src: string): () => void {
  const whenOnline = (): void => globalThis.addEventListener('online', add, { once: true });
  const add = (): void => {
    const script = document.createElement('script');
    script.src = src;
    script.onerror = whenOnline;
    document.head.append(script);
  };
  return () => (knownOffline() ? whenOnline() : add());
}

// As a page script it runs itself. `currentScript` is this one only until the first await.
if (typeof document !== 'undefined') {
  const src = document.currentScript?.getAttribute(CLIENT_OUTBOX_SRC_ATTRIBUTE);
  void bootReader(typeof src === 'string' ? outboxFetcher(src) : () => undefined);
}
