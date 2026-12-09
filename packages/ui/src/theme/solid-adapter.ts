// Solid runtime adapter: the shape of the runtime, and the ONE rule that decides which runtime a
// render gets. @ultimat3/ui imports *types* from solid-js and nothing else, so the package
// installs, typechecks, and tests with no reactive runtime present.
//
// The slot itself is `runtime-slot.ts`, not this file: `runtimeMissingError` below reaches
// `../errors`, which is side-effectful and unshakeable, so an island that only registers a runtime
// would pay the error registry for it (`scripts/ui-barrel-bytes.test.ts`).

import type { Accessor, Context, EffectFunction, Owner, Setter, SignalOptions } from 'solid-js';
import { runtimeMissingError } from '../errors';
import { INERT_SOLID_RUNTIME } from './inert-runtime';
import { registeredSolidRuntime } from './runtime-slot';

export type { Accessor, Owner, Setter };

/**
 * Solid 2's own context type, never a restatement: the context IS its provider component
 * (`<Ctx value={…}>`), with `id` and `defaultValue` on it. A hand-written copy drifted once
 * already — it declared `children?` where Solid's provider takes `children`, so a real Solid did
 * not satisfy the shape this package documented (issue #246).
 */
export type SolidContext<T> = Context<T>;

/** What a signal may hold: anything but a function, which Solid 2 reads as a compute or updater. */
// biome-ignore lint/complexity/noBannedTypes: Solid's own signature excludes exactly `Function`
export type SignalValue<T> = Exclude<T, Function>;

/**
 * The exact slice of Solid 2 the design system touches — ten functions, and the registration is
 * meant to be handed exactly those ten as NAMED imports: `setSolidRuntime({ createContext,
 * useContext, createSignal, createMemo, createEffect, onCleanup, createRoot, getOwner,
 * runWithOwner, untrack })`. Each signature is
 * the subset of Solid's own overloads this package calls, so the real functions satisfy it — the
 * `runtimeOf` fixture compiles that assignment against the installed `solid-js` — while a fake or
 * the inert runtime implements one plain signature. A `typeof import('solid-js')` namespace still
 * satisfies this shape, but a namespace object passed to a function is one the bundler cannot
 * shake: every export of solid-js stays in the chunk.
 */
export interface SolidRuntime {
  createContext<T>(defaultValue: T): SolidContext<T>;
  useContext<T>(context: SolidContext<T>): T;
  /**
   * A signal never holds a function: Solid 2 reads one as a writable memo's compute. `ownedWrite`
   * admits writes from the owning computation for intentional synchronization, such as a keyed
   * row update or a mount effect flushed under the island's owner.
   */
  createSignal<T>(
    value: SignalValue<T>,
    options?: Pick<SignalOptions<T>, 'ownedWrite'>,
  ): [Accessor<T>, Setter<T>];
  createMemo<T>(compute: () => T): Accessor<T>;
  /**
   * Solid 2's split effect: `compute` tracks and must not write, `apply` runs untracked after the
   * graph settles and may return the cleanup that runs before the next apply and on disposal.
   * The one-function form is gone from Solid 2 — calling it there throws inside the scheduler.
   */
  createEffect<T>(compute: () => T, apply: EffectFunction<T, T>): void;
  onCleanup(fn: () => void): void;
  /**
   * An owner of its own for a keyed row, disposed by the row rule rather than by a re-run. Solid 2
   * links a root to the owner it is created under, so `createRoot` alone is not enough: see
   * `getOwner` and `runWithOwner`.
   */
  createRoot<T>(fn: (dispose: () => void) => T): T;
  /**
   * `getOwner` in a component body, then `runWithOwner(owner, () => createRoot(…))` from the
   * computation that maps the rows: a row is the BODY's child, never the computation's. Solid
   * disposes what a computation owns each time it re-runs, so a row built under it kept its markup
   * and lost every binding in it on the next live update (v30; again under Solid 2's linked roots).
   * The body's owner also carries the contexts — `useUi()` in a cell reads the provider's value.
   */
  getOwner(): Owner | null;
  runWithOwner<T>(owner: Owner | null, fn: () => T): T;
  /**
   * A read on purpose outside the graph: a seed taken once, a value an effect's `apply` consults.
   * Solid 2's development build warns on any reactive read a body or an apply makes untracked
   * (`STRICT_READ_UNTRACKED`); `untrack` is how a component says the read is meant.
   */
  untrack<T>(fn: () => T): T;
}

/**
 * A DOM is the whole of the question. With one, a component that reaches for a runtime nobody
 * registered is a real bug — the theme toggle that does nothing — so it throws. Without one there
 * is no reactivity to lose: the server calls each component once, through an inert JSX factory,
 * and `INERT_SOLID_RUNTIME` is an honest account of that, not a degradation of a working path.
 *
 * The same probe `browserThemeEnv()` uses, for the same reason and with the same answer.
 */
function hasDom(): boolean {
  return typeof document !== 'undefined' && typeof window !== 'undefined';
}

export function solid(): SolidRuntime {
  const runtime = registeredSolidRuntime();
  if (runtime !== null) return runtime;
  if (hasDom()) {
    // Two lines to paste, and both are real: `x g resource` writes exactly them into the slice's
    // `*-form.island.tsx`. The line this used to hand out was `setSolidRuntime(await
    // import('solid-js'))`, which makes `mount` ASYNC for nothing — an island chunk already
    // carries Solid statically, because the same file imports `render` from `solid-js/web`.
    throw runtimeMissingError(
      'a registered Solid runtime',
      // ONE literal, never a concatenation: `fix-scan.ts` reads a single literal in this position
      // and counts anything else `unreadable`, so a fix split across `+` is a fix the gate stops
      // checking.
      "import { createContext, createEffect, createMemo, createRoot, createSignal, getOwner, onCleanup, runWithOwner, untrack, useContext } from 'solid-js';   // at the top of your *.island.tsx, and `setSolidRuntime({ createContext, useContext, createSignal, createMemo, createEffect, onCleanup, createRoot, getOwner, runWithOwner, untrack });` as the first line of its mount(), above render() — ten named imports, never `import * as`, which keeps all of solid-js in the chunk; a server render needs none",
    );
  }
  return INERT_SOLID_RUNTIME;
}
