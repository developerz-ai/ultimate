// Where a stack of toasts rests beside the bars at its edge of the window, and that the bars it
// looks for are marked. That it is measured at the right moments is
// `packages/cli/e2e/ui-mobile-frame.e2e.test.ts`'s, in a real browser.

import '../theme/ambient';
import { describe, expect, test } from 'bun:test';
import { renderNodes, withAttr } from '@ultimat3/core/render-nodes';
import { AppShell } from '../components/AppShell';
import { BulkBar } from '../components/BulkBar';
import { restingDistance } from './edge-bars';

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
