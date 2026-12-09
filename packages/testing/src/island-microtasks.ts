// A synchronous checkpoint of the fixture's explicit queueMicrotask callbacks. Promise reactions
// still belong to the native queue and cannot be flushed by a synchronous fixture call.

export interface MicrotaskCheckpoint {
  /** Installed as the island's `queueMicrotask`: queued here AND on the real queue. */
  readonly queueMicrotask: (callback: () => void) => void;
  /**
   * Run intercepted callbacks, including the ones those queue. Each runs once.
   * A native Promise reaction can still be pending when this checkpoint returns.
   */
  readonly drain: () => void;
}

/**
 * `real` is the process's own `queueMicrotask`, captured before the fake is installed: every task
 * still reaches it, so an `await` in a test flushes exactly what it flushed before this existed.
 */
export function microtaskCheckpoint(
  real: (callback: () => void) => void = globalThis.queueMicrotask,
): MicrotaskCheckpoint {
  const pending = new Set<() => void>();
  return {
    queueMicrotask: (callback) => {
      const task = (): void => {
        if (pending.delete(task)) callback();
      };
      pending.add(task);
      real(task);
    },
    drain: () => {
      // Set iteration visits callbacks appended by an earlier callback. A callback that throws
      // leaves the rest on the native queue.
      for (const task of pending) task();
    },
  };
}
