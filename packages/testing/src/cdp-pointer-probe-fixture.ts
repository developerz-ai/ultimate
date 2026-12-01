// The scripted page the pointer probe's tests run against: fake nodes whose rects follow the
// frame count, a hit test the scene answers, a fake clock advanced 16 ms per animation frame, and
// an optional viewport. A fixture, shared by `cdp-pointer-probe.test.ts` (the actionability rule)
// and `cdp-pointer-probe-edges.test.ts` (layout edge cases).

import { type PointerProbe, pointerProbe } from './cdp-pointer-probe';

export interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface FakeNode {
  localName: string;
  id: string;
  className: string;
  contains: (other: unknown) => boolean;
  /** An ancestor a scene models: its overflow, its client box and its own rect. */
  parentElement?: FakeNode | null;
  style?: Record<string, string>;
  clientLeft?: number;
  clientTop?: number;
  clientWidth?: number;
  clientHeight?: number;
  offsetWidth?: number;
  offsetHeight?: number;
  getBoundingClientRect?: () => Box;
}

export interface FakeTarget extends FakeNode {
  getBoundingClientRect: () => Box;
  scrollIntoView: () => void;
}

export const node = (localName: string, id = '', className = ''): FakeNode => {
  const self: FakeNode = { localName, id, className, contains: (other) => other === self };
  return self;
};

export const BOX: Box = { left: 10, top: 20, width: 100, height: 40 };

/** What the page does as frames pass. `frame` counts the frames the probe has waited for. */
export interface Scene {
  /** The element the selector matches at this frame (`null`: none). */
  readonly target: (frame: number) => FakeTarget | null;
  /** What `elementFromPoint` answers at this frame for that target. */
  readonly hit?: (frame: number, target: FakeTarget, x: number, y: number) => FakeNode | null;
  /** The document's <body> and root element, when a scene says which ancestor is which. */
  readonly body?: FakeNode;
  readonly root?: FakeNode;
}

/** A target whose rect at each frame is `rectAt(frame)`; every read is counted in `reads`. */
export const targetWith = (
  frameOf: () => number,
  rectAt: (frame: number) => Box,
  id = 'go',
): FakeTarget & { reads: number; scrolls: number } => {
  const base = node('button', id) as FakeTarget & { reads: number; scrolls: number };
  base.reads = 0;
  base.scrolls = 0;
  base.getBoundingClientRect = () => {
    base.reads += 1;
    return rectAt(frameOf());
  };
  base.scrollIntoView = () => {
    base.scrolls += 1;
  };
  return base;
};

/**
 * Runs the probe. Each animation frame advances a fake clock by 16 ms, so a timeout is the clock's
 * and a probe that spun without waiting for frames would be caught by `frames`.
 */
export async function run(
  scene: (frameOf: () => number) => Scene,
  timeoutMs = 200,
  selector = '#go',
  viewport: { width: number; height: number } | undefined = undefined,
  prefer: readonly [number, number] | null = null,
): Promise<{ answer: PointerProbe; frames: number; styleReads: number }> {
  let styleReads = 0;
  let frames = 0;
  let clock = 0;
  const { target, hit, body, root } = scene(() => frames);
  const document = {
    querySelector: () => target(frames),
    body,
    documentElement: root,
    elementFromPoint: (x: number, y: number) => {
      const current = target(frames);
      if (current === null) return null;
      return hit === undefined ? current : hit(frames, current, x, y);
    },
  };
  const perf = { now: () => clock };
  const requestAnimationFrame = (cb: () => void): number => {
    frames += 1;
    clock += 16;
    queueMicrotask(cb);
    return 0;
  };
  const probe = new Function(
    'document',
    'requestAnimationFrame',
    'performance',
    'innerWidth',
    'innerHeight',
    'getComputedStyle',
    `return ${pointerProbe(selector, timeoutMs, prefer)}`,
  );
  // An ancestor's overflow comes off `style` when a scene gives one: visible otherwise.
  const computedStyle = (n: { style?: Record<string, string> }): Record<string, string> => {
    styleReads += 1;
    return n.style ?? { overflowX: 'visible', overflowY: 'visible' };
  };
  const answer = (await probe(
    document,
    requestAnimationFrame,
    perf,
    viewport?.width,
    viewport?.height,
    computedStyle,
  )) as PointerProbe;
  return { answer, frames, styleReads };
}

/** The window the scenes run in. */
export const WINDOW = { width: 800, height: 600 };

/** An ancestor that clips: its overflow per axis, its client box and its own rect. */
export const pane = (
  id: string,
  rect: Box,
  overflow: { x: string; y: string },
  extra: Record<string, unknown> = {},
): FakeNode => {
  const one = node('div', id);
  Object.assign(one, {
    style: { overflowX: overflow.x, overflowY: overflow.y },
    clientLeft: 0,
    clientTop: 0,
    clientWidth: rect.width,
    clientHeight: rect.height,
    getBoundingClientRect: (): Box => rect,
    ...extra,
  });
  return one;
};
