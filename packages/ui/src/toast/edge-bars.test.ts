// Where a stack of toasts rests beside the bars at its edge of the window, when that is measured, and
// that the bars it looks for are marked. That a press reaches every control then is
// `packages/cli/e2e/ui-mobile-frame.e2e.test.ts`'s, in a real browser.

import '../theme/ambient';
import { afterEach, describe, expect, test } from 'bun:test';
import { renderNodes, withAttr } from '@ultimat3/core/render-nodes';
import { AppShell } from '../components/AppShell';
import { BulkBar } from '../components/BulkBar';
import { restingDistance, restOnBars } from './edge-bars';

const WINDOW = 844;
const NAV = { near: 0, far: 56 };
/** A selection's bar on top of the navigation. */
const STUCK = { near: 56, far: 204 };

describe('restingDistance', () => {
  test('with nothing at the edge the stack rests on the edge itself', () => {
    expect(restingDistance([], WINDOW, 90)).toBe(0);
  });

  test('beyond the navigation, and beyond a bar that stands on it, in any order', () => {
    expect(restingDistance([NAV], WINDOW, 90)).toBe(56);
    expect(restingDistance([STUCK, NAV], WINDOW, 90)).toBe(204);
    expect(restingDistance([NAV, STUCK], WINDOW, 90)).toBe(204);
  });

  test('a bar that has left the edge is no longer in the way once the stack fits before it', () => {
    const left = (by: number) => ({ near: STUCK.near + by, far: STUCK.far + by });
    expect(restingDistance([NAV, left(89)], WINDOW, 90)).toBe(204 + 89);
    expect(restingDistance([NAV, left(90)], WINDOW, 90)).toBe(56);
  });

  test('a bar off the screen, or with no size, is in nobody’s way', () => {
    expect(restingDistance([{ near: 900, far: 1050 }], WINDOW, 90)).toBe(0);
    expect(restingDistance([{ near: -160, far: -10 }], WINDOW, 90)).toBe(0);
    expect(restingDistance([{ near: 844, far: 844 }], WINDOW, 90)).toBe(0);
  });

  test('a window with no gap high enough leaves the stack at its edge, on the screen', () => {
    expect(restingDistance([{ near: 0, far: 784 }], WINDOW, 90)).toBe(0);
  });
});

test('the bars a toast stays clear of are marked: the header, the bottom bar, a selection’s bar', () => {
  const marked = (nodes: ReturnType<typeof renderNodes>): number =>
    withAttr(nodes, 'data-edge-bar').length;
  const shell = { children: 'body', header: 'top' };
  expect(marked(renderNodes(AppShell, { ...shell, bottomNav: 'bar' }))).toBe(2);
  // A header that scrolls away stands at no edge.
  expect(marked(renderNodes(AppShell, { ...shell, stickyHeader: false }))).toBe(0);
  expect(marked(renderNodes(BulkBar, {}))).toBe(1);
});

describe('restOnBars', () => {
  const NAMES = [
    'document',
    'ResizeObserver',
    'addEventListener',
    'removeEventListener',
    'requestAnimationFrame',
    'cancelAnimationFrame',
  ] as const;
  const real = NAMES.map((name) => Object.getOwnPropertyDescriptor(globalThis, name));
  afterEach(() => {
    NAMES.forEach((name, at) => {
      const was = real[at];
      if (was === undefined) Reflect.deleteProperty(globalThis, name);
      else Object.defineProperty(globalThis, name, was);
    });
  });

  /** A phone's window with the navigation at its lower edge, and a region that holds `toasts`. */
  const phone = (toasts: { shown: boolean }) => {
    const heard = new Map<string, () => void>();
    const observed: unknown[] = [];
    const frames = new Map<number, () => void>();
    let resized = (): void => {};
    let reads = 0;
    const box = (top: number, bottom: number) => ({
      getBoundingClientRect: () => {
        reads += 1;
        return { top, bottom, height: bottom - top };
      },
    });
    const nav = box(788, 844);
    const styles = new Map<string, string>();
    const region = {
      ...box(0, 90),
      querySelector: () => (toasts.shown ? {} : null),
      style: { setProperty: (name: string, value: string) => styles.set(name, value) },
    } as unknown as HTMLElement;
    const stub = (name: (typeof NAMES)[number], value: unknown): void => {
      Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    };
    stub('document', {
      querySelectorAll: () => [nav],
      documentElement: { clientHeight: WINDOW },
    });
    stub('addEventListener', (type: string, run: () => void) => heard.set(type, run));
    stub('removeEventListener', (type: string) => heard.delete(type));
    stub(
      'ResizeObserver',
      class {
        constructor(run: () => void) {
          resized = run;
        }
        observe(target: unknown): void {
          observed.push(target);
        }
        disconnect(): void {
          observed.length = 0;
        }
      },
    );
    stub('requestAnimationFrame', (run: () => void) => frames.set(frames.size + 1, run).size);
    stub('cancelAnimationFrame', (at: number) => frames.delete(at));
    const nextFrame = (): void => {
      const due = [...frames.values()];
      frames.clear();
      for (const run of due) run();
    };
    const page = { heard, observed, frames, styles, region, nav };
    return { ...page, nextFrame, resize: () => resized(), reads: () => reads };
  };

  test('a page with no toast is never measured, however much it scrolls', () => {
    const { heard, region, styles, reads } = phone({ shown: false });
    restOnBars(region, 'end');
    heard.get('scroll')?.();
    heard.get('resize')?.();
    expect(reads()).toBe(0);
    expect(styles.size).toBe(0);
  });

  test('a toast is placed beyond the bar at its own edge, and the bar is watched for its size', () => {
    const toasts = { shown: true };
    const lower = phone(toasts);
    restOnBars(lower.region, 'end');
    lower.heard.get('scroll')?.();
    expect(lower.styles.get('--toast-rests')).toBe('56px');
    expect(lower.observed).toContain(lower.nav);
    const upper = phone(toasts);
    restOnBars(upper.region, 'start');
    upper.heard.get('scroll')?.();
    // The navigation is at the other edge: nothing is in the way.
    expect(upper.styles.get('--toast-rests')).toBe('0px');
  });

  test('a toast that comes is placed at once, and the bars are watched a frame later', () => {
    const { observed, styles, region, nav, resize, nextFrame } = phone({ shown: true });
    restOnBars(region, 'end');
    resize();
    expect(styles.get('--toast-rests')).toBe('56px');
    // Watched inside the observer's own call, a bar above the region in the document is an error
    // event of the browser's ("ResizeObserver loop completed with undelivered notifications").
    expect(observed).toEqual([region]);
    nextFrame();
    expect(observed).toEqual([region, nav]);
  });

  test('stopped before that frame, it watches no bar in it', () => {
    const { observed, frames, region, resize, nextFrame } = phone({ shown: true });
    const stop = restOnBars(region, 'end');
    resize();
    resize();
    expect(frames.size).toBe(1);
    stop();
    nextFrame();
    expect(observed).toEqual([]);
  });

  test('stopped, it hears and watches nothing any more', () => {
    const { heard, observed, region } = phone({ shown: true });
    const stop = restOnBars(region, 'end');
    expect([...heard.keys()].sort()).toEqual(['resize', 'scroll']);
    stop();
    expect([heard.size, observed.length]).toEqual([0, 0]);
  });

  test('a browser with no observer leaves the region at the edge, and listens to nothing', () => {
    const { heard, region } = phone({ shown: true });
    Reflect.deleteProperty(globalThis, 'ResizeObserver');
    restOnBars(region, 'end')();
    expect(heard.size).toBe(0);
  });
});
