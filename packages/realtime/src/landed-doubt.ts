// The mark on an error that a write may have been saved in spite of it, where the error itself cannot
// say so: a disk that refused to queue a write already sent, a merge that threw over a saved one. On
// the error and under a `Symbol.for` key, because an island and the page boot are two bundles.

const DOUBT: unique symbol = Symbol.for('ultimate.may-have-landed');

/** Marks and hands back `error`. A frozen or a primitive one stays unmarked, never a second throw. */
export function doubtful<E>(error: E): E {
  if (typeof error === 'object' && error !== null) {
    Reflect.defineProperty(error, DOUBT, { value: true });
  }
  return error;
}

export const inDoubt = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && Reflect.get(error, DOUBT) === true;
