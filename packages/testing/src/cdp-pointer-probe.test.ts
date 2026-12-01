// The in-page actionability wait, run against a scripted document: a rect that moves, an element
// painted over the target, a missing one. The browser's own layout is the e2e suite's; what is
// proved here is the rule — two equal frames, then a hit test that lands on the target.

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

const node = (localName: string, id = '', className = ''): FakeNode => {
  const self: FakeNode = { localName, id, className, contains: (other) => other === self };
  return self;
};

const BOX: Box = { left: 10, top: 20, width: 100, height: 40 };

describe('pointerProbe', () => {
  test('a still, uncovered target is answered at its centre, after one scroll', async () => {
    const { answer, scrolled } = await probeWithTarget([BOX], (target) => target);
    expect(answer).toEqual({ at: [60, 40] });
    expect(scrolled()).toBe(1);
  });

  test('a rect that moves is not pressed until it holds, and the point is the settled one', async () => {
    const moved: Box = { left: 10, top: 220, width: 100, height: 40 };
    const { answer } = await probeWithTarget([BOX, { ...BOX, top: 120 }, moved], (t) => t);
    expect(answer).toEqual({ at: [60, 240] });
  });

  test('an element painted over the target never clears, and is named', async () => {
    const veil = node('div', 'overlay', 'veil');
    const { answer } = await probeWithTarget([BOX], () => veil, 60);
    expect(answer).toEqual({ blocked: 'covered by <div#overlay.veil>' });
  });

  test('a point outside the viewport is named as nothing', async () => {
    const { answer } = await probeWithTarget([BOX], () => null, 60);
    expect('blocked' in answer && answer.blocked).toContain('nothing');
  });

  test('a child of the target counts as the target', async () => {
    const { answer } = await probeWithTarget([BOX], (t) => {
      const child = node('span');
      t.contains = (other) => other === child || other === t;
      return child;
    });
    expect(answer).toEqual({ at: [60, 40] });
  });

  test('a selector nothing matches is missing', async () => {
    const run = new Function('document', `return ${pointerProbe('#none', 50)}`);
    expect(await run({ querySelector: () => null })).toEqual({ missing: true });
  });
});

/** Like `probe`, but the hit test is handed the target node itself. */
async function probeWithTarget(
  rects: readonly Box[],
  hit: (target: FakeNode) => FakeNode | null,
  timeoutMs = 200,
): Promise<{ answer: PointerProbe; scrolled: () => number }> {
  const target = node('button', 'go');
  let reads = 0;
  let scrolled = 0;
  const el = Object.assign(target, {
    getBoundingClientRect: () => rects[Math.min(reads++, rects.length - 1)],
    scrollIntoView: () => {
      scrolled += 1;
    },
  });
  const document = {
    querySelector: () => el,
    elementFromPoint: () => hit(target),
  };
  const run = new Function(
    'document',
    'requestAnimationFrame',
    `return ${pointerProbe('#go', timeoutMs)}`,
  );
  const answer = (await run(document, (cb: () => void) => {
    queueMicrotask(cb);
    return 0;
  })) as PointerProbe;
  return { answer, scrolled: () => scrolled };
}
