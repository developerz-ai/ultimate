// The layout edge cases of the actionability wait (#1525), each on the scripted page: repeated
// layout shifts, a scroll pane that clips the target, a target only part of which can be hit, a
// target that never holds still, and the two things the probe does not search (iframes and shadow
// roots), which it must name rather than time out on. What the browser lays out is the e2e
// suite's; what is proved here is the probe's rule for it.

import { describe, expect, test } from 'bun:test';
import { pointerProbe } from './cdp-pointer-probe';
import {
  type Box,
  type FakeNode,
  node,
  run,
  targetWith,
  WINDOW,
} from './cdp-pointer-probe-fixture';

describe('pointerProbe edge cases', () => {
  test('two equal layout shifts to the same offscreen place are each scrolled back from', async () => {
    const shown: Box = { left: 10, top: 20, width: 100, height: 40 };
    const pushed: Box = { left: 10, top: 1500, width: 100, height: 40 };
    const back: Box = { left: 10, top: 300, width: 100, height: 40 };
    const veil = node('div', 'veil');
    let el: ReturnType<typeof targetWith> | undefined;
    const { answer } = await run(
      (frameOf) => {
        // On screen once, shifted away (scroll 2 brings it back, but an overlay covers it), then
        // shifted to the very same place again; scroll 3 brings it back with the overlay gone.
        el = targetWith(frameOf, (frame) => {
          const scrolls = el?.scrolls ?? 0;
          if (frame < 1) return shown;
          if (scrolls < 2) return pushed;
          if (scrolls === 2) return frame < 4 ? back : pushed;
          return back;
        });
        return { target: () => el ?? null, hit: (_f, t) => ((el?.scrolls ?? 0) < 3 ? veil : t) };
      },
      400,
      '#go',
      WINDOW,
    );
    expect(answer).toEqual({ at: [60, 320] });
    expect(el?.scrolls).toBe(3);
  });

  test('a target only part of whose box can be hit is pressed where it can', async () => {
    const around: Box = { left: 0, top: 0, width: 200, height: 200 };
    const page = node('div', 'page');
    const { answer } = await run(
      (frameOf) => {
        const el = targetWith(frameOf, () => around);
        // A clip-path (or a transform's empty corner) removes the middle: only x < 90 is the target.
        return { target: () => el, hit: (_f, t, x) => (x < 90 ? t : page) };
      },
      200,
      '#go',
      WINDOW,
    );
    expect(answer).toEqual({ at: [50, 50] });
  });

  test('a target that never holds still says it kept moving, and names the wait', async () => {
    const { answer } = await run(
      (frameOf) => {
        const el = targetWith(frameOf, (frame) => ({
          left: 10 + frame * 3,
          top: 20,
          width: 100,
          height: 40,
        }));
        return { target: () => el };
      },
      100,
      '#go',
      WINDOW,
    );
    expect('blocked' in answer && answer.blocked).toContain('kept moving');
    expect('blocked' in answer && answer.blocked).toContain('animation');
  });

  test('an iframe over the target is named, with the limit that its content is not searched', async () => {
    const frame: FakeNode = node('iframe', 'ad');
    const { answer } = await run(
      (frameOf) => {
        const el = targetWith(frameOf, () => ({ left: 10, top: 20, width: 100, height: 40 }));
        return { target: () => el, hit: () => frame };
      },
      100,
      '#go',
      WINDOW,
    );
    const why = 'blocked' in answer ? answer.blocked : '';
    expect(why).toContain('<iframe#ad>');
    expect(why).toContain('not searched');
  });

  test('a selector that matches nothing says what a page with iframes or shadow roots hides', async () => {
    const host = Object.assign(node('x-card'), { shadowRoot: {} });
    const probe = new Function('document', `return ${pointerProbe('#inside', 50)}`);
    const answer = await probe({
      querySelector: () => null,
      querySelectorAll: (selector: string) =>
        selector === 'iframe, frame' ? [node('iframe')] : [host, node('p')],
    });
    expect(answer).toEqual({ missing: true, unsearched: ['an iframe', 'an open shadow root'] });
  });

  test('a page with neither has nothing to add to a missing selector', async () => {
    const probe = new Function('document', `return ${pointerProbe('#none', 50)}`);
    expect(await probe({ querySelector: () => null, querySelectorAll: () => [] })).toEqual({
      missing: true,
    });
  });

  test('a pointer already on the target keeps its point, so a hover that covers the middle is not chased', async () => {
    const around: Box = { left: 0, top: 0, width: 200, height: 200 };
    const menu = node('ul', 'menu');
    // Both the middle and the quarter the pointer reached hit the target now: the pointer's own
    // position is answered, not the middle the first sample would have preferred.
    const { answer } = await run(
      (frameOf) => {
        const el = targetWith(frameOf, () => around);
        return { target: () => el, hit: () => el };
      },
      200,
      '#go',
      WINDOW,
      [50, 50],
    );
    expect(answer).toEqual({ at: [50, 50] });
    // It no longer hits: the probe picks a point that does, and names nothing else.
    const moved = await run(
      (frameOf) => {
        const el = targetWith(frameOf, () => around);
        return { target: () => el, hit: (_f, t, x) => (x < 90 ? menu : t) };
      },
      200,
      '#go',
      WINDOW,
      [50, 50],
    );
    expect(moved.answer).toEqual({ at: [100, 100] });
  });

  test.each([
    ['top left', (x: number, y: number) => x < 100 && y < 100, [50, 50]],
    ['top right', (x: number, y: number) => x > 100 && y < 100, [150, 50]],
    ['bottom left', (x: number, y: number) => x < 100 && y > 100, [50, 150]],
    ['bottom right', (x: number, y: number) => x > 100 && y > 100, [150, 150]],
  ] as const)(
    'a target hittable only in its %s quarter is pressed there',
    async (_label, hittable, at) => {
      const around: Box = { left: 0, top: 0, width: 200, height: 200 };
      const page = node('div', 'page');
      const { answer } = await run(
        (frameOf) => {
          const el = targetWith(frameOf, () => around);
          return { target: () => el, hit: (_f, t, x, y) => (hittable(x, y) ? t : page) };
        },
        200,
        '#go',
        WINDOW,
      );
      expect(answer).toEqual({ at });
    },
  );

  test('a target hidden at first and then animating is reported as moving, not as having no box', async () => {
    const none: Box = { left: 0, top: 0, width: 0, height: 0 };
    const { answer } = await run(
      (frameOf) => {
        const el = targetWith(frameOf, (frame) =>
          frame < 3 ? none : { left: frame * 5, top: 20, width: 100, height: 40 },
        );
        return { target: () => el };
      },
      200,
      '#go',
      WINDOW,
    );
    expect('blocked' in answer && answer.blocked).toContain('kept moving');
  });

  test('a point inside an iframe that is a descendant of the target is not a hit: the click would go into the frame', async () => {
    const around: Box = { left: 0, top: 0, width: 200, height: 200 };
    const veil = node('div', 'veil');
    const frame = node('iframe', 'embed');
    // The wrapper's middle is covered, its top-left quarter is the iframe, its top-right is the wrapper.
    const hit = (target: FakeNode, x: number, y: number): FakeNode =>
      x < 100 && y < 100 ? frame : x > 100 && y < 100 ? target : veil;
    const answer = await run(
      (frameOf) => {
        const el = targetWith(frameOf, () => around);
        el.contains = (other) => other === el || other === frame;
        return { target: () => el, hit: (_f, t, x, y) => hit(t, x, y) };
      },
      200,
      '#go',
      WINDOW,
    );
    expect(answer.answer).toEqual({ at: [150, 50] });
    // The pointer already on the iframe's point does not keep it either.
    const kept = await run(
      (frameOf) => {
        const el = targetWith(frameOf, () => around);
        el.contains = (other) => other === el || other === frame;
        return { target: () => el, hit: (_f, t, x, y) => hit(t, x, y) };
      },
      200,
      '#go',
      WINDOW,
      [50, 50],
    );
    expect(kept.answer).toEqual({ at: [150, 50] });
  });

  test('when only an iframe is under every point, it is named with the limit', async () => {
    const around: Box = { left: 0, top: 0, width: 200, height: 200 };
    const frame = node('iframe', 'embed');
    const { answer } = await run(
      (frameOf) => {
        const el = targetWith(frameOf, () => around);
        el.contains = (other) => other === el || other === frame;
        return { target: () => el, hit: () => frame };
      },
      100,
      '#go',
      WINDOW,
    );
    expect('blocked' in answer && answer.blocked).toContain('<iframe#embed>');
    expect('blocked' in answer && answer.blocked).toContain('not searched');
  });

  test('an iframe that is itself the target is not a hit: the press goes into its document', async () => {
    const { answer } = await run(
      (frameOf) => {
        const el = targetWith(
          frameOf,
          () => ({ left: 10, top: 20, width: 100, height: 40 }),
          'embed',
        );
        Object.assign(el, { localName: 'iframe' });
        return { target: () => el };
      },
      100,
      '#embed',
      WINDOW,
    );
    const why = 'blocked' in answer ? answer.blocked : '';
    expect(why).toContain('<iframe#embed>');
    expect(why).toContain('not searched');
  });
});
