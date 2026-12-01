// The in-page actionability wait, run against a scripted document and a fake clock: a rect that
// moves, an element painted over the target for a while or for good, a node replaced by a render,
// a missing one. The browser's own layout is the e2e suite's; what is proved here is the rule —
// two equal samples, then a hit test that lands on the target — and that it ends by the clock.

import { describe, expect, test } from 'bun:test';
import { type PointerProbe, pointerProbe } from './cdp-pointer-probe';

interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface FakeNode {
  localName: string;
  id: string;
  className: string;
  contains: (other: unknown) => boolean;
}

interface FakeTarget extends FakeNode {
  getBoundingClientRect: () => Box;
  scrollIntoView: () => void;
}

const node = (localName: string, id = '', className = ''): FakeNode => {
  const self: FakeNode = { localName, id, className, contains: (other) => other === self };
  return self;
};

const BOX: Box = { left: 10, top: 20, width: 100, height: 40 };

/** What the page does as frames pass. `frame` counts the frames the probe has waited for. */
interface Scene {
  /** The element the selector matches at this frame (`null`: none). */
  readonly target: (frame: number) => FakeTarget | null;
  /** What `elementFromPoint` answers at this frame for that target. */
  readonly hit?: (frame: number, target: FakeTarget, x: number, y: number) => FakeNode | null;
}

/** A target whose rect at each frame is `rectAt(frame)`; every read is counted in `reads`. */
const targetWith = (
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
async function run(
  scene: (frameOf: () => number) => Scene,
  timeoutMs = 200,
  selector = '#go',
  viewport: { width: number; height: number } | undefined = undefined,
): Promise<{ answer: PointerProbe; frames: number }> {
  let frames = 0;
  let clock = 0;
  const { target, hit } = scene(() => frames);
  const document = {
    querySelector: () => target(frames),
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
    `return ${pointerProbe(selector, timeoutMs)}`,
  );
  const answer = (await probe(
    document,
    requestAnimationFrame,
    perf,
    viewport?.width,
    viewport?.height,
  )) as PointerProbe;
  return { answer, frames };
}

describe('pointerProbe', () => {
  test('a still, uncovered target is answered at its centre after one scroll and two samples', async () => {
    let el: ReturnType<typeof targetWith> | undefined;
    const { answer } = await run((frameOf) => {
      el = targetWith(frameOf, () => BOX);
      return { target: () => el ?? null };
    });
    expect(answer).toEqual({ at: [60, 40] });
    expect(el?.scrolls).toBe(1);
    expect(el?.reads).toBe(2);
  });

  test('a rect that moves is not accepted until it holds for two samples at the final position', async () => {
    const moved: Box = { left: 10, top: 220, width: 100, height: 40 };
    const path = [BOX, { ...BOX, top: 120 }, moved];
    let el: ReturnType<typeof targetWith> | undefined;
    const { answer } = await run((frameOf) => {
      el = targetWith(frameOf, (frame) => path[Math.min(frame, path.length - 1)] as Box);
      return { target: () => el ?? null };
    });
    expect(answer).toEqual({ at: [60, 240] });
    // Three positions, then the final one a second time: one sample at it would have resolved early.
    expect(el?.reads).toBe(4);
  });

  test('a target that starts with no layout box is scrolled to again when it gets one', async () => {
    const hidden: Box = { left: 0, top: 0, width: 0, height: 0 };
    const shown: Box = { left: 10, top: 900, width: 100, height: 40 };
    let el: ReturnType<typeof targetWith> | undefined;
    const { answer } = await run((frameOf) => {
      el = targetWith(frameOf, (frame) => (frame < 3 ? hidden : shown));
      return { target: () => el ?? null };
    });
    expect(answer).toEqual({ at: [60, 920] });
    // Once at the start, which did nothing to a node with no box, and once when it appeared.
    expect(el?.scrolls).toBe(2);
  });

  test('a target hidden again and shown below the fold is scrolled to again', async () => {
    const shown: Box = { left: 10, top: 20, width: 100, height: 40 };
    const hidden: Box = { left: 0, top: 0, width: 0, height: 0 };
    const below: Box = { left: 10, top: 1500, width: 100, height: 40 };
    const veil = node('div', 'veil');
    let el: ReturnType<typeof targetWith> | undefined;
    const { answer } = await run((frameOf) => {
      // Visible but covered, then gone, then back somewhere else and free.
      el = targetWith(frameOf, (frame) => (frame < 2 ? shown : frame < 4 ? hidden : below));
      return {
        target: () => el ?? null,
        hit: (frame, target) => (frame < 2 ? veil : target),
      };
    });
    expect(answer).toEqual({ at: [60, 1520] });
    // The start, then the return from no box: two scrolls, the second after it came back.
    expect(el?.scrolls).toBe(2);
  });

  test('a wrapped inline target is hit-tested on its own fragments, not the empty middle of the box around them', async () => {
    const long: Box = { left: 0, top: 0, width: 400, height: 20 };
    const short: Box = { left: 0, top: 20, width: 40, height: 20 };
    const around: Box = { left: 0, top: 0, width: 400, height: 40 };
    const emptiness = node('div', 'page');
    const { answer } = await run((frameOf) => {
      const el = targetWith(frameOf, () => around);
      Object.assign(el, { getClientRects: () => [long, short] });
      // The centre of the box around both (200, 20) is blank page; each fragment's own centre is the link.
      return {
        target: () => el,
        hit: (_frame, target) => target,
      };
    });
    expect(answer).toEqual({ at: [200, 10] });
    const blankCentre = await run((frameOf) => {
      const el = targetWith(frameOf, () => around);
      Object.assign(el, { getClientRects: () => [long, short] });
      // Only the SECOND fragment is really the link: the first fragment's centre is covered.
      let probed = 0;
      return {
        target: () => el,
        hit: () => {
          probed += 1;
          return probed % 2 === 1 ? emptiness : el;
        },
      };
    });
    expect(blankCentre.answer).toEqual({ at: [20, 30] });
  });

  test('a target taller than the window is pressed at the middle of the part that shows', async () => {
    const tall: Box = { left: 0, top: 0, width: 100, height: 1400 };
    const { answer } = await run(
      (frameOf) => {
        const el = targetWith(frameOf, () => tall);
        // Only what is on screen can be hit: below the window there is nothing.
        return {
          target: () => el,
          hit: (_frame, target, _x, y) => (y < 600 ? target : null),
        };
      },
      200,
      '#go',
      { width: 800, height: 600 },
    );
    expect(answer).toEqual({ at: [50, 300] });
  });

  test('a target pushed below the fold by a layout shift is scrolled to again', async () => {
    const shown: Box = { left: 10, top: 20, width: 100, height: 40 };
    const pushed: Box = { left: 10, top: 1500, width: 100, height: 40 };
    const back: Box = { left: 10, top: 300, width: 100, height: 40 };
    let el: ReturnType<typeof targetWith> | undefined;
    const { answer } = await run(
      (frameOf) => {
        // On screen for the first sample, then a shift pushes it out of the window; scrolling brings it back.
        el = targetWith(frameOf, (frame) =>
          frame < 1 ? shown : (el?.scrolls ?? 0) >= 2 ? back : pushed,
        );
        return { target: () => el ?? null };
      },
      200,
      '#go',
      { width: 800, height: 600 },
    );
    expect(answer).toEqual({ at: [60, 320] });
    expect(el?.scrolls).toBe(2);
  });

  test('a target that cannot be scrolled into view is scrolled at once from the same place, then refused by the clock', async () => {
    const stuck: Box = { left: 10, top: 1500, width: 100, height: 40 };
    let el: ReturnType<typeof targetWith> | undefined;
    const { answer } = await run(
      (frameOf) => {
        el = targetWith(frameOf, () => stuck);
        return { target: () => el ?? null, hit: () => null };
      },
      100,
      '#go',
      { width: 800, height: 600 },
    );
    expect('blocked' in answer).toBe(true);
    // The first aim at it, and no more from the same position: not one scroll per frame.
    expect(el?.scrolls).toBe(2);
  });

  test('an overlay that clears on a later frame does not fail the click', async () => {
    const veil = node('div', 'overlay', 'veil');
    const { answer, frames } = await run((frameOf) => {
      const el = targetWith(frameOf, () => BOX);
      return { target: () => el, hit: (frame, target) => (frame < 4 ? veil : target) };
    });
    expect(answer).toEqual({ at: [60, 40] });
    expect(frames).toBe(4);
  });

  test('an overlay that never clears ends by the clock, names it, and does not spin', async () => {
    const veil = node('div', 'overlay', 'veil');
    const { answer, frames } = await run((frameOf) => {
      const el = targetWith(frameOf, () => BOX);
      return { target: () => el, hit: () => veil };
    }, 100);
    expect(answer).toEqual({ blocked: 'covered by <div#overlay.veil>' });
    // 100 ms at 16 ms a frame: a handful of frames, never the thousands a busy loop would take.
    expect(frames).toBeLessThanOrEqual(8);
    expect(frames).toBeGreaterThan(2);
  });

  test('a point outside the viewport is named as nothing, by the clock', async () => {
    const { answer, frames } = await run((frameOf) => {
      const el = targetWith(frameOf, () => BOX);
      return { target: () => el, hit: () => null };
    }, 100);
    expect('blocked' in answer && answer.blocked).toContain('nothing');
    expect(frames).toBeLessThanOrEqual(8);
  });

  test('a node replaced by a render is measured anew, not the detached one', async () => {
    const detached = targetWith(
      () => 0,
      () => BOX,
      'go',
    );
    let current: FakeTarget = detached;
    const replacement: Box = { left: 0, top: 300, width: 50, height: 50 };
    const { answer } = await run((frameOf) => {
      const fresh = targetWith(frameOf, () => replacement);
      return {
        target: (frame) => {
          // The render swaps the node in after the first sample.
          if (frame >= 1) current = fresh;
          return current;
        },
      };
    });
    expect(answer).toEqual({ at: [25, 325] });
  });

  test('a node that leaves the page for good is reported as gone, by the clock', async () => {
    let first = true;
    const { answer } = await run((frameOf) => {
      const el = targetWith(frameOf, () => BOX);
      return {
        target: () => {
          if (first) {
            first = false;
            return el;
          }
          return null;
        },
      };
    }, 100);
    expect(answer).toEqual({ blocked: 'it left the page' });
  });

  test('a child of the target counts as the target', async () => {
    const child = node('span');
    const { answer } = await run((frameOf) => {
      const el = targetWith(frameOf, () => BOX);
      el.contains = (other) => other === child || other === el;
      return { target: () => el, hit: () => child };
    });
    expect(answer).toEqual({ at: [60, 40] });
  });

  test('a selector nothing matches is missing, at once', async () => {
    const probe = new Function('document', `return ${pointerProbe('#none', 50)}`);
    expect(await probe({ querySelector: () => null })).toEqual({ missing: true });
  });
});
