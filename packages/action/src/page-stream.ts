/**
 * A streamed call belongs to the page that reads it. A browser keeps a page somebody left whole for
 * the back button (the back/forward cache), with its open connections: the server went on writing,
 * a model went on generating, and over HTTP/1.1 the sixth such stream left the next page none to load by.
 */

import { UltimateError } from '@ultimat3/core/page';

/**
 * `open`'s stream, ended when the page goes into that cache. The reader is told before the page is
 * frozen, so a page that comes back is one whose read has failed, never one still waiting. A page
 * that is not kept needs none of this: the browser closes its connections as it unloads.
 */
export async function* pageStream<TChunk, TOutput>(
  name: string,
  caller: AbortSignal | undefined,
  open: (signal: AbortSignal) => AsyncGenerator<TChunk, TOutput, undefined>,
): AsyncGenerator<TChunk, TOutput, undefined> {
  const left = new AbortController();
  const leave = (event: Event): void => {
    if (Reflect.get(event, 'persisted') === true) left.abort(pageLeft(name));
  };
  const listens = typeof addEventListener === 'function';
  if (listens) addEventListener('pagehide', leave);
  try {
    return yield* open(caller === undefined ? left.signal : AbortSignal.any([caller, left.signal]));
  } catch (error) {
    // Not every browser fails a body with the signal's own reason; some say `AbortError` instead.
    throw left.signal.aborted ? left.signal.reason : error;
  } finally {
    if (listens) removeEventListener('pagehide', leave);
  }
}

/** Core's code for a call nobody waits for: what the reader of the stream branches on. */
const pageLeft = (name: string): UltimateError =>
  new UltimateError({
    code: 'X_ABORTED',
    cause: `the page was left while "${name}" was streaming`,
    fix: `${name}.stream(input)   // in the catch around the read: keep what arrived, offer the call again`,
  });
