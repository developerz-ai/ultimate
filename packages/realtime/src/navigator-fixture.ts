/**
 * A browser's `navigator` in the place of the runtime's own, for one test. Bun has a global
 * `navigator` too, so a test that DELETED its stand-in left every later one in the process with
 * none: which test then failed was the order's to say (#2110). Test-only: the `-fixture.ts`
 * negation in `package.json`'s `files` keeps it out of the tarball.
 */

/** Seats `navigator`. The answer puts back what was there, nothing at all included; idempotent. */
export function standInNavigator(navigator: object): () => void {
  const own = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', {
    value: navigator,
    configurable: true,
    writable: true,
  });
  return () => {
    if (own === undefined) Reflect.deleteProperty(globalThis, 'navigator');
    else Object.defineProperty(globalThis, 'navigator', own);
  };
}
