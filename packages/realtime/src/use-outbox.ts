// The page outbox as getters a component reads: how many writes wait to be sent, and which ones the
// server refused. Read off the outbox the boot seated (`outbox-slot.ts`), never built here, so an
// island asking ships the slot and none of the queue. A server render holds nothing queued.

import { peekOutbox, type RefusedWrite } from './outbox-slot';
import { installedPage } from './page-store';
import { isServerRender, ownedRelease, signalFor } from './reactivity';

export interface OutboxView extends Disposable {
  /** Stop listening — the component's cleanup does it too. The outbox stays, with its writes. */
  release(): void;
  /** Writes queued and not yet taken by the server; `0` before the boot has opened the outbox. */
  readonly size: number;
}

/** The queued writes the server refused for good, until the page says it has dealt with each. */
export interface RefusedWrites extends Disposable {
  /** Stop listening — the component's cleanup does it too. The refused writes stay on disk. */
  release(): void;
  /** In queue order, each with the input the user made and the server's `error`. */
  readonly writes: readonly RefusedWrite[];
  /** Forget one: it was shown, or sent again by the user as a new write. */
  dismiss(key: string): Promise<void>;
}

/** `moved` on every change of the page's outbox, from the boot on. Returns the release. */
function watchOutbox(hook: string, moved: () => void): () => void {
  let unsubscribe: () => void = () => undefined;
  let released = false;
  // After the boot: it seats the outbox, and a queue a previous load left is on disk until then.
  void installedPage(hook).booted.then(() => {
    const outbox = peekOutbox();
    if (released || outbox === undefined) return;
    unsubscribe = outbox.subscribe(moved);
    moved();
  });
  return ownedRelease(() => {
    released = true;
    unsubscribe();
  });
}

/** The reactive read both hooks make, and its release. */
function outboxSignal(
  hook: string,
  signal: ReturnType<typeof signalFor>,
): [() => number, () => void] {
  const [version, setVersion] = signal(0);
  // Counted here, never read back off the signal: a read in the callback is a reactive read
  // outside any tracking scope, which Solid 2's development build reports.
  let moves = 0;
  return [version, watchOutbox(hook, () => setVersion(++moves))];
}

const nothing = (): void => undefined;

const SERVER_RENDER: OutboxView = Object.freeze({
  release: nothing,
  [Symbol.dispose]: nothing,
  size: 0,
});

const SERVER_REFUSED: RefusedWrites = Object.freeze({
  release: nothing,
  [Symbol.dispose]: nothing,
  writes: Object.freeze([]),
  dismiss: () => Promise.resolve(),
});

export function useOutbox(): OutboxView {
  const signal = signalFor('useOutbox');
  if (isServerRender()) return SERVER_RENDER;
  const [version, release] = outboxSignal('useOutbox', signal);
  return {
    release,
    [Symbol.dispose]: release,
    get size() {
      version();
      return peekOutbox()?.size ?? 0;
    },
  };
}

/**
 * What an island renders so a write queued offline is never lost without a word: the server refused
 * it on replay, its optimistic row is gone, and this still holds what the user made.
 */
export function useRefusedWrites(): RefusedWrites {
  const signal = signalFor('useRefusedWrites');
  if (isServerRender()) return SERVER_REFUSED;
  const [version, release] = outboxSignal('useRefusedWrites', signal);
  return {
    release,
    [Symbol.dispose]: release,
    get writes() {
      version();
      return peekOutbox()?.refused?.() ?? [];
    },
    dismiss: async (key) => peekOutbox()?.dismiss?.(key),
  };
}
