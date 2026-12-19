// The reactive shell over `toastStore`, and the whole of what it adds: the queue lands in a
// signal, so `<Toaster>` re-renders when a message arrives or a dwell runs out.
//
// The subscription lives in an EFFECT, which is the package's one seam for DOM-only work: a server
// render never runs it, so the store is never subscribed to on a path where no timer can fire and
// the region renders empty — which is exactly what a document needs to carry before the first
// message, since a live region created with its content already inside it is not announced.

import { solid } from '../theme/solid-adapter';
import type { ToastQueue } from './toast-state';
import type { ToastStore } from './toast-store';

export function useToasts(store: ToastStore): () => ToastQueue {
  const runtime = solid();
  // Island bootstrap can flush the subscription effect under the render owner.
  const [queue, setQueue] = runtime.createSignal<ToastQueue>(store.queue(), { ownedWrite: true });

  runtime.createEffect(
    () => undefined,
    () => {
      const unsubscribe = store.subscribe((next) => {
        setQueue(next);
      });
      // A toast shown between the render and this effect would otherwise never be seen: the
      // signal holds the queue as it was when the component body ran.
      setQueue(store.queue());
      return unsubscribe;
    },
  );

  return queue;
}
