// The supervisor's wait after a save its next child could not boot from: a syntax error in
// `app.config.ts` or in a package every module imports ends the child before it serves, and `x dev`
// ended with it, so the save that repaired the file reached nobody. Loaded only then.

// why: a synchronous probe; Bun has no existence check for a directory.
import { existsSync } from 'node:fs';
import { watchTree } from './dev-watch-tree';

/** Resolves `true` on the next save under `root`; `false` when there is no root left to save in. */
export async function nextSave(root: string, stopped: AbortSignal): Promise<boolean> {
  if (!existsSync(root)) return false;
  const { promise, resolve } = Promise.withResolvers<boolean>();
  const watcher = watchTree({ root, onChange: () => resolve(true) });
  const onStop = (): void => resolve(false);
  stopped.addEventListener('abort', onStop, { once: true });
  if (stopped.aborted) onStop();
  try {
    return await promise;
  } finally {
    stopped.removeEventListener('abort', onStop);
    watcher.close();
  }
}
