// Whose visit an `isr` render runs in, and what becomes of the page once that visitor is gone. The
// page is stored for everybody, so a render cut short under one visitor may not answer the next.

import { throwIfAborted, tryUseContext } from '@ultimat3/core';

/** The signal of the visit this call runs in: a leader's closed tab is not the joiners' failure. */
export const visitorSignal = (): AbortSignal | undefined => tryUseContext()?.signal;

/**
 * `render`'s page, refused with `X_ABORTED` when its visitor left before it settled. The reads after
 * that moment were rejected, and a `load` that catches them answers "no rows" or a 503: a page like
 * any other to the store. Refused, the flight is led again by whoever still waits.
 */
export async function renderedForVisitor<T>(render: () => T | Promise<T>): Promise<T> {
  const ctx = tryUseContext();
  const page = await render();
  if (ctx !== undefined) throwIfAborted(ctx);
  return page;
}
