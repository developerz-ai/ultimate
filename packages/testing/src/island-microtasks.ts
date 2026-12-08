// The browser's microtask checkpoint, taken where a browser takes one. Solid 2 lands a signal write
// on a microtask (`queueMicrotask`), and a browser drains every microtask as an event listener
// returns — so a page's next script already reads the DOM the handler's write produced. A test
// reading the DOM right after `fire` is that next script, and it must see the same.

interface Task {
  readonly run: () => void;
  done: boolean;
}

export interface MicrotaskCheckpoint {
  /** Installed as the island's `queueMicrotask`: queued here AND on the real queue. */
  readonly queueMicrotask: (callback: () => void) => void;
  /**
   * Run every callback queued so far — and the ones those queue — now, in order. Each runs once:
   * the real microtask finds it done and does nothing, so a checkpoint never reorders or repeats
   * the queue, it only takes it earlier.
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
  const pending: Task[] = [];
  const runOnce = (task: Task): void => {
    if (task.done) return;
    task.done = true;
    const at = pending.indexOf(task);
    if (at >= 0) pending.splice(at, 1);
    task.run();
  };
  return {
    queueMicrotask: (callback) => {
      const task: Task = { run: callback, done: false };
      pending.push(task);
      real(() => runOnce(task));
    },
    drain: () => {
      // A throw propagates to the test that fired: it is the handler's own failure. What it left
      // queued still runs on the real queue.
      for (let task = pending[0]; task !== undefined; task = pending[0]) runOnce(task);
    },
  };
}
