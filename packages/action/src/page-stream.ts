/**
 * A streamed call belongs to the page that reads it. A browser keeps a page somebody left whole for
 * the back button (the back/forward cache), with its open connections: the server went on writing,
 * a model went on generating, and over HTTP/1.1 the sixth such stream left the next page none to load by.
 */

import { UltimateError } from '@ultimat3/core/page';

/**
 * `open`'s stream, ended when the page goes into that cache. A reader waiting for a chunk is told
 * before the page is frozen, so none comes back still waiting; one paused between two reads is told at
 * its next. A page that is not kept needs none of this: the browser closes its connections itself.
 */
export async function* pageStream<TChunk, TOutput>(
  name: string,
  caller: AbortSignal | undefined,
  open: (signal: AbortSignal) => AsyncGenerator<TChunk, TOutput, undefined>,
): AsyncGenerator<TChunk, TOutput, undefined> {
  const left = new AbortController();
  const signal = caller === undefined ? left.signal : AbortSignal.any([caller, left.signal]);
  const leave = (event: Event): void => {
    if (Reflect.get(event, 'persisted') === true) left.abort(pageLeft(name));
  };
  // Whatever ends the stream takes the listener off: the page, and the caller, whose reason the page
  // then cannot replace. Neither needs the reader, who may have dropped its iterator without a word.
  if (typeof addEventListener === 'function') addEventListener('pagehide', leave, { signal });
  try {
    return yield* open(signal);
  } catch (error) {
    // Not every browser fails a body with the signal's own reason; some say `AbortError` instead.
    throw left.signal.aborted ? left.signal.reason : error;
  } finally {
    left.abort();
  }
}

/** Core's code for a call nobody waits for: what the reader of the stream branches on. */
const pageLeft = (name: string): UltimateError =>
  new UltimateError({
    code: 'X_ABORTED',
    cause: `the page was left while "${name}" was streaming`,
    fix: `${name}.stream(input)   // in the catch around the read: keep what arrived, offer the call again`,
  });
