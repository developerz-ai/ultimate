// A ref callback whose teardown belongs to the scope that BUILT the element. Solid 2 refuses
// `onCleanup` inside a ref callback (`CLEANUP_IN_FORBIDDEN_SCOPE`), and the refusal halts every
// later update of the island — only its development build says so; production runs on, leaking.

import type { SolidRuntime } from '../theme/solid-adapter';

/** Where a binding registers its teardown: the shape `onCleanup` itself has. */
export type RefCleanup = (fn: () => void) => void;

/**
 * Call where the element is built — a component body, a keyed row's factory — never inside a
 * ref. `bind` gets the element and a `cleanup` to register its teardown with; every teardown runs
 * when the building scope is disposed, or before `bind` runs again for a new element.
 */
export function ownedRef<E>(
  rt: Pick<SolidRuntime, 'onCleanup'>,
  bind: (el: E, cleanup: RefCleanup) => void,
): (el: E) => void {
  const teardowns: (() => void)[] = [];
  const release = (): void => {
    for (const teardown of teardowns.splice(0)) teardown();
  };
  rt.onCleanup(release);
  return (el) => {
    release();
    bind(el, (fn) => teardowns.push(fn));
  };
}
