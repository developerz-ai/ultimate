// TEST-ONLY. Mounts an entry the way an island does — DOM present, a Solid runtime registered,
// refs attached, effects run — over a fake page whose frame clock a test drives by hand. The
// runtime is a hand-written ten-function one (effects apply after refs, cleanups on unmount), and
// every element is permissive: the question this harness serves is what an entry CALLS.

import type { JSX } from '@solidjs/web';
import { attachRef, nodesOf, type RenderNode } from '@ultimat3/core/render-nodes';
import { type SolidRuntime, setSolidRuntime } from '@ultimat3/ui';
import type { Accessor, Context, Setter } from 'solid-js';
// Deep, test-only: the slot's reset is not public API, and a registration left behind would leak
// into every later test file in this process.
import { clearSolidRuntime } from '../../ui/src/theme/runtime-slot';
import { FakeCanvas } from './fake-host-fixture';

type Listener = (event: unknown) => void;

/** An element: attributes, listeners, a box, a 2D/WebGL2 context, and a no-op for anything else. */
function fakeElement(tag: string, webgl2: boolean): Record<string, unknown> {
  const canvas = new FakeCanvas();
  if (!webgl2) canvas.gl = null;
  const base: Record<string, unknown> = {
    tagName: tag.toUpperCase(),
    textContent: '',
    style: { setProperty: () => {}, removeProperty: () => {} },
    dataset: {},
    setAttribute: canvas.setAttribute.bind(canvas),
    getAttribute: canvas.getAttribute.bind(canvas),
    removeAttribute: canvas.removeAttribute.bind(canvas),
    addEventListener: canvas.addEventListener.bind(canvas),
    removeEventListener: canvas.removeEventListener.bind(canvas),
    getContext: canvas.getContext.bind(canvas),
    getBoundingClientRect: () => ({ x: 0, y: 0, top: 0, left: 0, width: 400, height: 300 }),
    contains: () => false,
    matches: () => false,
    closest: () => null,
    querySelectorAll: () => [],
    width: 300,
    height: 150,
  };
  return new Proxy(base, {
    get: (target, key) =>
      key in target ? target[key as string] : typeof key === 'string' ? () => undefined : undefined,
    set: (target, key, value) => {
      target[key as string] = value;
      return true;
    },
  });
}

/** Reports each target on observe: on screen, 400x300. `report` replays it, on or off screen. */
class FakeObserver {
  readonly targets = new Set<unknown>();
  constructor(private readonly callback: (entries: unknown[], observer: unknown) => void) {}
  observe(target: unknown): void {
    this.targets.add(target);
    this.report(target, true);
  }
  report(target: unknown, inside: boolean): void {
    this.callback(
      [
        {
          target,
          isIntersecting: inside,
          intersectionRatio: inside ? 1 : 0,
          contentRect: { width: 400, height: 300 },
        },
      ],
      this,
    );
  }
  unobserve(target: unknown): void {
    this.targets.delete(target);
  }
  disconnect(): void {
    this.targets.clear();
  }
}

/** The DOM globals a mount reaches. `frame()` runs every queued animation frame once. */
export interface FakePage {
  /** Runs every queued frame callback once; answers how many ran. */
  readonly frame: () => number;
  /** Hides or shows the tab, firing `visibilitychange`. */
  readonly setHidden: (hidden: boolean) => void;
  /** Scrolls every observed element off or back on screen, through each IntersectionObserver. */
  readonly setOnScreen: (inside: boolean) => void;
  /** Turns the OS reduced-motion preference on or off, firing the query's `change`. */
  readonly setReducedMotion: (reduced: boolean) => void;
  readonly restore: () => void;
}

const GLOBALS = [
  'document',
  'window',
  'requestAnimationFrame',
  'cancelAnimationFrame',
  'ResizeObserver',
  'IntersectionObserver',
  'MutationObserver',
  'matchMedia',
  'getComputedStyle',
] as const;

export function installFakePage(): FakePage {
  const scope = globalThis as Record<string, unknown>;
  const saved = new Map(GLOBALS.map((name) => [name, scope[name]]));
  let queue = new Map<number, () => void>();
  let next = 0;
  let clock = 0;
  const html = fakeElement('html', false);
  const documentListeners = new Map<string, Set<Listener>>();
  const intersections = new Set<FakeObserver>();
  const mediaListeners = new Set<Listener>();
  let reduced = false;
  const fakeDocument: Record<string, unknown> = {
    documentElement: html,
    hidden: false,
    visibilityState: 'visible',
    addEventListener: (type: string, fn: Listener) =>
      documentListeners.set(type, (documentListeners.get(type) ?? new Set()).add(fn)),
    removeEventListener: (type: string, fn: Listener) => documentListeners.get(type)?.delete(fn),
  };
  Object.assign(scope, {
    document: fakeDocument,
    window: { devicePixelRatio: 2 },
    requestAnimationFrame: (fn: (now: number) => void) => {
      next += 1;
      queue.set(next, () => fn(clock));
      return next;
    },
    cancelAnimationFrame: (id: number) => queue.delete(id),
    ResizeObserver: FakeObserver,
    IntersectionObserver: class extends FakeObserver {
      override observe(target: unknown): void {
        intersections.add(this);
        super.observe(target);
      }
    },
    MutationObserver: FakeObserver,
    matchMedia: (query: string) => ({
      matches: reduced && query.includes('reduce'),
      addEventListener: (_type: string, fn: Listener) => mediaListeners.add(fn),
      removeEventListener: (_type: string, fn: Listener) => mediaListeners.delete(fn),
    }),
    getComputedStyle: () => ({ getPropertyValue: () => '120 80 200' }),
  });
  return {
    frame: () => {
      clock += 16;
      const due = queue;
      queue = new Map();
      for (const run of due.values()) run();
      return due.size;
    },
    setHidden: (hidden) => {
      fakeDocument['hidden'] = hidden;
      fakeDocument['visibilityState'] = hidden ? 'hidden' : 'visible';
      for (const fn of documentListeners.get('visibilitychange') ?? []) fn({});
    },
    setOnScreen: (inside) => {
      for (const observer of intersections) {
        for (const target of observer.targets) observer.report(target, inside);
      }
    },
    setReducedMotion: (next) => {
      reduced = next;
      for (const fn of mediaListeners) fn({});
    },
    restore: () => {
      for (const [name, value] of saved) {
        if (value === undefined) delete scope[name];
        else scope[name] = value;
      }
    },
  };
}

/** A ten-function runtime: effects queued until `flush`, cleanups kept for unmount. */
function harnessRuntime(effects: (() => void)[], cleanups: (() => void)[]): SolidRuntime {
  return {
    // Solid 2's context IS its provider component, with `id` and `defaultValue` on it.
    createContext: (defaultValue) =>
      Object.assign((p: { children: JSX.Element }): JSX.Element => p.children, {
        id: Symbol('ctx'),
        defaultValue,
      }),
    useContext: <T>(context: Context<T>): T => context.defaultValue as T,
    // Solid's setter also takes an updater; a signal never holds a function, so one is always that.
    // biome-ignore lint/complexity/noBannedTypes: `SolidRuntime.createSignal`'s own parameter, restated.
    createSignal: <T>(value: Exclude<T, Function>): [Accessor<T>, Setter<T>] => {
      let current = value as T;
      const set = (next: unknown): T => {
        current = typeof next === 'function' ? (next as (prev: T) => T)(current) : (next as T);
        return current;
      };
      return [() => current, set as Setter<T>];
    },
    createMemo: (fn) => fn,
    // Solid 2's split effect: the apply's returned cleanup runs on unmount, as Solid runs it.
    createEffect: (compute, apply) =>
      effects.push(() => {
        const cleanup = apply(compute());
        if (typeof cleanup === 'function') cleanups.push(cleanup);
      }),
    onCleanup: (fn) => cleanups.push(fn),
    createRoot: (fn) => fn(() => {}),
    // One pass, no reactive graph: there is no owner to hand back, and running under one is a call.
    getOwner: () => null,
    runWithOwner: (_owner, fn) => fn(),
    untrack: (fn) => fn(),
  };
}

/** Renders `component`, hands every ref a fake element, runs its effects; the answer unmounts. */
export function mountEntry(
  component: unknown,
  props: Record<string, unknown>,
  options: { readonly webgl2?: boolean } = {},
): () => void {
  const effects: (() => void)[] = [];
  const cleanups: (() => void)[] = [];
  setSolidRuntime(harnessRuntime(effects, cleanups));
  try {
    const nodes: RenderNode[] = nodesOf((component as (p: unknown) => unknown)(props));
    for (const node of nodes) {
      if (typeof node.props['ref'] === 'function')
        attachRef(node, fakeElement(String(node.type), options.webgl2 ?? true));
    }
    for (const effect of effects) effect();
  } finally {
    clearSolidRuntime();
  }
  return () => {
    for (const cleanup of cleanups.splice(0)) cleanup();
  };
}
