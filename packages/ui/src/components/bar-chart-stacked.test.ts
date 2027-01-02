// `BarChart stacked`: any number of series in one bar per key. The geometry first (each segment sits
// on the ones before it, a loss hangs, a gap draws nothing), then the markup and what it says.

import { describe, expect, test } from 'bun:test';
import { byTag, one, renderNodes, withAttr } from '@ultimat3/core/render-nodes';
import { FRAMEWORK_CATALOG } from '@ultimat3/i18n';
import { UI_KEYS } from '../i18n-keys';
import { BarChart } from './BarChart';
import {
  axisOf,
  BAR_CHART,
  type BarRect,
  barRects,
  groupedBarRects,
  secondaryRects,
  stackedBarRects,
  stackedExtent,
  valueY,
  zeroY,
} from './bar-chart-view';
import type { ChartSeries } from './chart-frame-view';
import '../theme/ambient';

const FLOOR = BAR_CHART.top + BAR_CHART.plot;
const keys = ['09:00', '10:00', '11:00'];
const runs: readonly ChartSeries[] = [
  { label: 'Done', values: [6, 0, 2] },
  { label: 'Waiting', values: [3, 0, null] },
  { label: 'Failed', values: [1, 0, 2], tone: 'danger' },
];
const bottom = (rect: BarRect | null | undefined): number =>
  rect === null || rect === undefined ? Number.NaN : rect.y + rect.height;
/** `[series][key]`, asserted there. */
function at(rects: readonly (readonly (BarRect | null)[])[], s: number, k: number): BarRect {
  const rect = rects[s]?.[k] ?? null;
  if (rect === null) expect.unreachable(`no bar for series ${s}, key ${k}`);
  return rect;
}

describe('unit · the geometry of a stack', () => {
  test('the axis reads the tallest total, and always includes zero and the references', () => {
    expect(stackedExtent(runs)).toEqual({ min: 0, max: 10 });
    expect(stackedExtent(runs, [25])).toEqual({ min: 0, max: 25 });
    expect(stackedExtent([])).toEqual({ min: 0, max: 1 });
  });

  test('a stack of any number of series has an axis: none is an argument of one call', () => {
    const one = { label: 'x', values: [1] };
    const many = Array.from({ length: 1_000_000 }, () => one);
    expect(stackedExtent(many)).toEqual({ min: 0, max: 1_000_000 });
  });

  test('each segment begins where the one before it ends, and shares its slot', () => {
    const rects = stackedBarRects(keys.length, runs);
    const [done, waiting, failed] = [at(rects, 0, 0), at(rects, 1, 0), at(rects, 2, 0)];
    expect(bottom(done)).toBeCloseTo(FLOOR);
    expect(bottom(waiting)).toBeCloseTo(done.y);
    expect(bottom(failed)).toBeCloseTo(waiting.y);
    expect(failed.y).toBeCloseTo(BAR_CHART.top);
    expect(done.height / failed.height).toBeCloseTo(6);
    expect(new Set([done.x, waiting.x, failed.x]).size).toBe(1);
    expect(new Set([done.width, waiting.width, failed.width]).size).toBe(1);
  });

  test('a gap draws nothing and what comes after sits on what is known', () => {
    const rects = stackedBarRects(keys.length, runs);
    expect(rects[1]?.[2]).toBeNull();
    expect(bottom(at(rects, 2, 2))).toBeCloseTo(at(rects, 0, 2).y);
  });

  test('a key whose every value is zero is one stub, where a key with none known is nothing', () => {
    const zero = stackedBarRects(1, [
      { label: 'a', values: [null] },
      { label: 'b', values: [0] },
      { label: 'c', values: [0] },
    ]);
    expect(zero.map((row) => row[0]?.height ?? null)).toEqual([null, 2, null]);
    const unknown = stackedBarRects(1, [{ label: 'a', values: [null] }]);
    expect(unknown).toEqual([[null]]);
  });

  test('losses hang below zero in a stack of their own', () => {
    const series = [
      { label: 'In', values: [5] },
      { label: 'Out', values: [-3] },
      { label: 'Fees', values: [-2] },
    ];
    const extent = stackedExtent(series);
    expect(extent).toEqual({ min: -5, max: 5 });
    const rects = stackedBarRects(1, series);
    expect(bottom(at(rects, 0, 0))).toBeCloseTo(zeroY(extent));
    expect(at(rects, 1, 0).y).toBeCloseTo(zeroY(extent));
    expect(at(rects, 2, 0).y).toBeCloseTo(bottom(at(rects, 1, 0)));
    expect(bottom(at(rects, 2, 0))).toBeCloseTo(FLOOR);
  });
});

describe('unit · BarChart stacked, rendered', () => {
  const nodes = (over: Record<string, unknown> = {}) =>
    renderNodes(BarChart, { label: 'Runs per hour', keys, series: runs, stacked: true, ...over });

  test('one segment per known value above zero, each its series slot or its tone', () => {
    const bars = byTag(nodes(), 'rect');
    // 09:00 has three, 10:00 one stub, 11:00 two.
    expect(bars.map((bar) => String(bar.props['data-series']))).toEqual([
      ...['1', '2', '3'],
      '1',
      ...['1', '3'],
    ]);
    expect(withAttr(nodes(), 'data-tone', 'danger').length).toBeGreaterThanOrEqual(2);
    expect(withAttr(nodes(), 'data-stacked', 'true')).toHaveLength(6);
  });

  test('the axis shows the largest total, and the table every value with the gap named', () => {
    expect(one(withAttr(nodes(), 'data-axis', 'max'), 'max').props['children']).toBe('10');
    const cells = byTag(nodes(), 'td').map((cell) => String(cell.props['children']));
    // The empty corner, and three keys of three values.
    expect(cells).toHaveLength(10);
    expect(cells.filter((cell) => cell === FRAMEWORK_CATALOG[UI_KEYS.chartNone])).toHaveLength(1);
  });

  test('every segment can be reached and read: its key, its series, its own value', () => {
    const stops = withAttr(nodes({ focusable: true }), 'tabindex', 0);
    expect(stops).toHaveLength(6);
    expect(stops.slice(0, 3).map((stop) => stop.props['aria-label'])).toEqual([
      '09:00, Done: 6',
      '09:00, Waiting: 3',
      '09:00, Failed: 1',
    ]);
  });

  test('without it the series still stand side by side', () => {
    const grouped = renderNodes(BarChart, { label: 'x', keys, series: runs });
    const bars = byTag(grouped, 'rect');
    expect(bars).toHaveLength(8);
    expect(new Set(bars.map((bar) => bar.props['x'])).size).toBe(8);
    expect(bars.some((bar) => bar.props['data-stacked'] !== undefined)).toBe(false);
  });
});

describe('unit · values at the end of what a number holds', () => {
  const MAX = Number.MAX_VALUE;
  const one = (label: string, value: number) => ({ label, values: [value] });
  const finite = (rects: readonly (BarRect | null)[]): void => {
    for (const rect of rects) {
      expect(rect).not.toBeNull();
      for (const side of Object.values(rect ?? {})) expect(Number.isFinite(side)).toBe(true);
    }
  };

  // A sum past the largest number is `Infinity`, and a share of that is `NaN`: an svg draws none of it.
  test('a stack, a pair, a group and a lone bar are drawn at both ends, each with a height', () => {
    for (const [a, b] of [
      [MAX, MAX],
      [MAX, MAX / 2],
      [-MAX, -MAX],
      [MAX, -MAX],
      [Number.MIN_VALUE, Number.MIN_VALUE],
    ] as const) {
      const series = [one('a', a), one('b', b)];
      const pair = [{ key: 'k', value: a, secondary: Math.abs(b) }];
      const drawn = [
        ...stackedBarRects(1, series).flat(),
        ...groupedBarRects(1, series).flat(),
        ...barRects(pair),
        ...secondaryRects(pair),
        ...barRects([{ key: 'k', value: a }]),
      ];
      finite(drawn);
      for (const rect of drawn) expect(rect?.height).toBeGreaterThan(0);
    }
  });

  test('the bars keep their proportions there: twice the value is twice the height', () => {
    const heights = (rects: readonly (BarRect | null)[]) => rects.map((rect) => rect?.height ?? 0);
    for (const value of [1, 1e300, 2 ** 1022, MAX / 2]) {
      const series = [one('a', value), one('b', 2 * value)];
      for (const rects of [
        groupedBarRects(1, series).flat(),
        stackedBarRects(1, series).flat(),
        barRects([
          { key: 'a', value },
          { key: 'b', value: 2 * value },
        ]),
      ]) {
        const [small = 0, large = 0] = heights(rects);
        expect(large / small).toBeCloseTo(2);
      }
    }
  });

  test('a reference past it widens the plot for all: its line is at an end, the bars are where they were', () => {
    const extent = stackedExtent([one('a', 1), one('b', -1)], [MAX, -MAX]);
    expect(valueY(MAX, extent)).toBeCloseTo(BAR_CHART.top);
    expect(valueY(-MAX, extent)).toBeCloseTo(FLOOR);
    expect(valueY(1, extent)).toBeCloseTo(zeroY(extent));
    expect(axisOf(extent)).toEqual({ min: -MAX, max: MAX });
    // An ordinary chart has no factor, and one written as 33.4 took it is read as that.
    expect(stackedExtent([one('a', 3)])).toEqual({ min: 0, max: 3 });
    expect(valueY(3, { min: 0, max: 3 })).toBe(BAR_CHART.top);
  });
});

describe('unit · a segment too thin to see', () => {
  const stack = (...values: number[]) =>
    values.map((value, i) => ({ label: String(i), values: [value] }));

  test('stands 2px tall wherever it is in the stack, and the stack still ends where its sum does', () => {
    for (const values of [
      [1000, 1],
      [1, 1000],
      [500, 1, 500, 2],
      [1e16, 1],
      [1, 1e20],
      [Number.MAX_VALUE, Number.MIN_VALUE],
    ]) {
      const rects = stackedBarRects(1, stack(...values)).map((row) => row[0]);
      for (const [i, value] of values.entries()) {
        if (value < 100) expect(rects[i]?.height).toBeCloseTo(2);
        else expect(rects[i]?.height).toBeGreaterThan(40);
        expect(bottom(rects[i])).toBeCloseTo(i === 0 ? FLOOR : (rects[i - 1]?.y ?? Number.NaN));
      }
      expect(rects.at(-1)?.y).toBeCloseTo(BAR_CHART.top);
    }
  });

  test('a loss beside a far larger gain hangs its 2px below zero', () => {
    const series = [
      { label: 'In', values: [Number.MAX_VALUE, null] },
      { label: 'Out', values: [null, -Number.MIN_VALUE] },
    ];
    const loss = at(stackedBarRects(2, series), 1, 1);
    expect(loss.height).toBe(2);
    expect(loss.y).toBeCloseTo(zeroY(stackedExtent(series)));
  });

  test('a stack with no room for that is shared out, and never taller than it was', () => {
    const series = [
      { label: 'a', values: [1000, 2] },
      { label: 'b', values: [0, 1] },
      { label: 'c', values: [0, 27] },
    ];
    const rects = stackedBarRects(2, series).map((row) => row[1]);
    const whole = (30 / 1000) * BAR_CHART.plot;
    for (const rect of rects) expect(rect?.height).toBeCloseTo(whole / 3);
    expect(FLOOR - (rects[2]?.y ?? 0)).toBeCloseTo(whole);
  });

  test('a stack is as tall as one bar of its sum, the 2px of a tiny one included: never under a zero', () => {
    const tall = (rects: readonly (BarRect | null)[]) => rects.map((rect) => rect?.height ?? 0);
    const sums = [1000, 2, 30, 0];
    const bars = tall(barRects(sums.map((value) => ({ key: String(value), value }))));
    const halves = { label: 'half', values: sums.map((value) => value / 2) };
    const [under = [], over = []] = stackedBarRects(sums.length, [halves, halves]).map(tall);
    for (const [k, bar] of bars.entries()) {
      expect((under[k] ?? 0) + (over[k] ?? 0)).toBeCloseTo(bar);
      expect(bar).toBeGreaterThanOrEqual(2);
    }
  });

  test('a stack in which each segment can be seen is drawn to scale', () => {
    const heights = stackedBarRects(1, stack(20, 80, 400)).map((row) => row[0]?.height ?? 0);
    expect(heights).toEqual([20, 80, 400].map((value) => (value / 500) * BAR_CHART.plot));
  });

  test('one failure on a thousand done, and one done under a thousand failed', () => {
    for (const [value, secondary] of [
      [1000, 1],
      [1, 1000],
    ] as const) {
      const points = [{ key: 'k', value, secondary }];
      const [done, failed] = [barRects(points)[0], secondaryRects(points)[0]];
      expect(Math.min(done?.height ?? 0, failed?.height ?? 0)).toBeCloseTo(2);
      expect(bottom(done)).toBeCloseTo(FLOOR);
      expect(bottom(failed)).toBeCloseTo(done?.y ?? Number.NaN);
      expect(failed?.y).toBeCloseTo(BAR_CHART.top);
    }
    // Nothing known beneath it: it stands on the zero line, as it did.
    const alone = [
      { key: 'a', value: null, secondary: 1 },
      { key: 'b', value: 1000 },
    ];
    expect(barRects(alone)[0]).toBeNull();
    expect(secondaryRects(alone)[0]?.height).toBe(2);
    expect(bottom(secondaryRects(alone)[0])).toBeCloseTo(FLOOR);
  });
});

test('unit · a key of gaps and zeros reads each value a few times, not once per series', () => {
  let reads = 0;
  const count = 400;
  const series = Array.from({ length: count }, (_, index) => ({
    label: String(index),
    get values() {
      reads += 1;
      return [index < count / 2 ? null : 0];
    },
  }));
  const rects = stackedBarRects(1, series, { min: 0, max: 1 });
  expect(rects.flat().findIndex((rect) => rect !== null)).toBe(count / 2);
  expect(rects.flat().filter((rect) => rect !== null)).toHaveLength(1);
  expect(reads).toBeLessThanOrEqual(count * 4);
});
