// The runtime a server render gets: signals that hold, memos that recompute on read, effects and
// cleanups that never run. It is what a static page IS — markup with no reactive graph behind it —
// so nothing here is a stub waiting for a real implementation.

import type { JSX } from '@solidjs/web';
import type { Accessor, Setter, SignalValue, SolidContext, SolidRuntime } from './solid-adapter';

/**
 * Inert children pass straight through: the tree is already built by the time the renderer walks
 * it, so a provider has nothing to provide to. `useUi()` reads the request context instead — see
 * `ambientUiContext()`. Solid 2's context IS its provider component, so the inert one is too.
 */
function inertContext<T>(defaultValue: T): SolidContext<T> {
  const provider = (props: { value: T; children: JSX.Element }): JSX.Element => props.children;
  return Object.assign(provider, { id: Symbol('ultimate.ui.inert-context'), defaultValue });
}

/**
 * One frozen instance, never a factory. `uiContext()` caches its context keyed on runtime
 * identity, so a fresh object per call would rebuild the context on every read and hand two
 * consumers two contexts that are equal and not the same.
 */
export const INERT_SOLID_RUNTIME: SolidRuntime = Object.freeze({
  createContext: inertContext,

  // Every descendant is walked outside any owner, so the default value is the only value there
  // has ever been on this path — with a real Solid runtime registered too, which is why
  // `UiProvider` refuses the inert path rather than looking like it worked.
  useContext: <T>(context: SolidContext<T>): T => context.defaultValue as T,

  // A plain box. `createSignal` must still round-trip a write, because a component may set state
  // during its own render (a derived default), and reading back the value it just wrote is not
  // reactivity — it is assignment. Solid's setter also takes an updater, `(prev) => next`, and a
  // signal never holds a function, so a function argument is always one.
  createSignal: <T>(value: SignalValue<T>): [Accessor<T>, Setter<T>] => {
    let current = value as T;
    const set = (next: unknown): T => {
      current = typeof next === 'function' ? (next as (prev: T) => T)(current) : (next as T);
      return current;
    };
    return [() => current, set as Setter<T>];
  },

  // No graph to memoize against: recomputing on read is correct and cheaper than tracking.
  createMemo: <T>(compute: () => T): Accessor<T> => compute,

  // The one thing that MUST NOT run. Every effect in this package is DOM work — `showModal()`,
  // `addEventListener`, `IntersectionObserver` — and the server has no DOM to do it to.
  createEffect: () => {},

  onCleanup: () => {},

  // A server render is one pass: there is nothing to outlive, so a root is the call itself, and
  // its `dispose` has nothing to release.
  createRoot: <T>(fn: (dispose: () => void) => T): T => fn(() => {}),

  // No owners on a single pass: there is no tree of computations to hang anything from.
  getOwner: () => null,
  runWithOwner: <T>(_owner: unknown, fn: () => T): T => fn(),

  // Nothing is tracked on a single pass, so every read is already untracked.
  untrack: <T>(fn: () => T): T => fn(),
});
