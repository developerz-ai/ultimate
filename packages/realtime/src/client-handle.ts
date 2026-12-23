// What `subscribeLive` hands back: one registration as plain reads plus its listeners. Apart from the
// client that keeps the registration, because a handle holds no connection of its own.

import type { LiveHandle } from './client-contract';
import type { LiveCursor } from './cursor';
import type { LiveState, Registration } from './live-rows';

export interface HandleParts {
  readonly rows: () => readonly object[];
  readonly retry: () => boolean;
  readonly listeners: Set<() => void>;
  readonly unsubscribe: () => void;
}

export function liveHandle<R extends object>(
  registration: Registration,
  { rows, retry, listeners, unsubscribe }: HandleParts,
): LiveHandle<R> {
  return {
    // Rows are typed by the caller's query; on the wire every one is a JSON object.
    rows: () => rows() as readonly R[],
    state: (): LiveState => registration.state,
    cursor: (): LiveCursor | null => registration.cursor,
    error: (): unknown => registration.error,
    retry,
    onChange: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    unsubscribe,
    [Symbol.dispose]: unsubscribe,
  };
}
