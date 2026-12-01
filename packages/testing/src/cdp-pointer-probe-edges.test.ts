// The layout edge cases of the actionability wait (#1525), each on the scripted page: repeated
// layout shifts, a scroll pane that clips the target, a target only part of which can be hit, a
// target that never holds still, and the two things the probe does not search (iframes and shadow
// roots), which it must name rather than time out on. What the browser lays out is the e2e
// suite's; what is proved here is the probe's rule for it.

import { describe, expect, test } from 'bun:test';
import { pointerProbe } from './cdp-pointer-probe';
import { type Box, type FakeNode, node, run, targetWith } from './cdp-pointer-probe-fixture';

const WINDOW = { width: 800, height: 600 };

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

  test('a tall target in a small scroll pane is pressed on the strip the pane shows', async () => {
    const pane = node('div', 'pane');
    Object.assign(pane, {
      style: { overflowX: 'visible', overflowY: 'auto' },
      clientLeft: 0,
      clientTop: 0,
      clientWidth: 100,
      clientHeight: 100,
      getBoundingClientRect: (): Box => ({ left: 0, top: 0, width: 100, height: 100 }),
    });
    const page = node('div', 'page');
    const tall: Box = { left: 0, top: -450, width: 100, height: 1000 };
    const { answer } = await run(
      (frameOf) => {
        const el = targetWith(frameOf, () => tall);
        el.parentElement = pane;
        // Only the pane's strip shows the target: below it the page is hit, though the target's
        // box (clipped to the window alone) reaches y=550.
        return { target: () => el, hit: (_f, t, _x, y) => (y < 100 ? t : page) };
      },
      200,
      '#go',
      WINDOW,
    );
    expect(answer).toEqual({ at: [50, 50] });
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
});
