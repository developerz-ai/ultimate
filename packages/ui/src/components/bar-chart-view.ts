// The geometry of a BarChart, apart from its markup: where each bar sits, how tall it is, where
// zero and the grid lines fall. Signed: a negative bar hangs below a real zero line, `null` is no
// bar at all, and zero is a 2px stub on the line — three different marks for three facts.

import type { ChartSeries } from './chart-frame-view';
import { finiteOrNull } from './chart-frame-view';

export interface ChartPoint {
  /** The bar's name — a day, a bucket, a label. Read by `<title>` and the axis. */
  readonly key: string;
  /** `null` is unknown: no bar, and the table says so. Never zero-fill a gap. */
  readonly value: number | null;
  /**
   * A second series, stacked on `value` — failed on top of done. Absent or 0 draws nothing, so a
   * one-series chart is exactly the chart it was.
   */
  readonly secondary?: number | undefined;
}

export interface BarRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/**
 * 600 × 108, nearly 6:1, not 3:1: at dashboard width a taller box pushed the table — the thing
 * people came for — below the fold. `plot` is where bars live; `top` and the matching strip under
 * it only keep the outer grid hairlines off the edge. The axis labels are HTML OUTSIDE the svg
 * (issue 494) — inside a viewBox they scaled with it — so the box spends no strip on them.
 */
export const BAR_CHART = { width: 600, top: 2, plot: 104, height: 108, gap: 3 } as const;

/** Quarter lines. Four is what a reader can use to judge a bar's height without a y-axis. */
export const GRID_STEPS = [0.25, 0.5, 0.75, 1] as const;

/**
 * The shortest mark a known value draws: a zero is still visibly there, unlike a gap, and so is one
 * failure on top of a thousand done.
 */
const STUB = 2;

/** The value range the plot spans: always through zero, never empty, so it always divides. */
export interface BarExtent {
  readonly min: number;
  readonly max: number;
  /** What a value is multiplied by to be placed, `min` and `max` having been. Absent: 1 (`unitOf`). */
  readonly unit?: number;
}

/**
 * One factor for a whole chart, where a sum or a span of its values would pass the largest number there
 * is. A power of two: it rounds nothing, so the bars keep their proportions.
 */
const unitOf = (values: readonly (number | null | undefined)[]): number =>
  values.some((value) => Math.abs(finiteOrNull(value) ?? 0) > 1e300) ? 2 ** -64 : 1;

/** A value as it is placed; `null` is unknown. */
function placed(given: number | null | undefined, unit: number): number | null {
  const value = finiteOrNull(given);
  return value === null ? null : value * unit;
}

const positive = (value: number | null | undefined, unit: number): number =>
  Math.max(0, placed(value, unit) ?? 0);

/** Folds `also` (reference values) into a range already placed, keeping it non-empty. */
function widened(min: number, max: number, also: readonly number[], unit: number): BarExtent {
  const lo = Math.min(min, ...also.map((value) => value * unit));
  const hi = Math.max(max, ...also.map((value) => value * unit));
  return { min: lo, max: hi === lo ? lo + 1 : hi, ...(unit === 1 ? {} : { unit }) };
}

/** The ends of the axis as the chart says them, in the values' own size. */
export const axisOf = ({ min, max, unit = 1 }: BarExtent): BarExtent => ({
  min: min / unit,
  max: max / unit,
});

/**
 * The lowest and highest point — a stack's whole height — always including zero, and any
 * reference value in `also`, so a target above every bar is still on the plot.
 */
export function barExtent(points: readonly ChartPoint[], also: readonly number[] = []): BarExtent {
  const unit = unitOf([...points.flatMap((point) => [point.value, point.secondary]), ...also]);
  let min = 0;
  let max = 0;
  for (const point of points) {
    const value = placed(point.value, unit);
    if (value !== null && value < 0) min = Math.min(min, value);
    max = Math.max(max, positive(point.value, unit) + positive(point.secondary, unit));
  }
  return widened(min, max, also, unit);
}

/** The same over an n-series chart's every value. */
export function seriesExtent(
  series: readonly ChartSeries[],
  also: readonly number[] = [],
): BarExtent {
  const unit = unitOf([...series.flatMap((one) => one.values), ...also]);
  let min = 0;
  let max = 0;
  for (const one of series) {
    for (const raw of one.values) {
      const value = placed(raw, unit);
      if (value === null) continue;
      min = Math.min(min, value);
      max = Math.max(max, value);
    }
  }
  return widened(min, max, also, unit);
}

/** The same over a stack: per key the gains above zero and the losses below it, each summed. */
export function stackedExtent(
  series: readonly ChartSeries[],
  also: readonly number[] = [],
): BarExtent {
  const unit = unitOf([...series.flatMap((one) => one.values), ...also]);
  let min = 0;
  let max = 0;
  let count = 0;
  for (const one of series) count = Math.max(count, one.values.length);
  for (let k = 0; k < count; k += 1) {
    let up = 0;
    let down = 0;
    for (const one of series) {
      const value = placed(one.values[k], unit) ?? 0;
      if (value < 0) down += value;
      else up += value;
    }
    min = Math.min(min, down);
    max = Math.max(max, up);
  }
  return widened(min, max, also, unit);
}

/** The y of a value already placed: one of the plot's own, or a stack's sum of them. */
const placedY = (at: number, { min, max }: BarExtent): number =>
  BAR_CHART.top + ((max - at) / (max - min)) * BAR_CHART.plot;

/** The y of `value` in the plot. */
export function valueY(value: number, extent: BarExtent): number {
  return placedY(value * (extent.unit ?? 1), extent);
}

/** The y of the zero line — the plot's floor for an all-positive chart. */
export function zeroY(extent: BarExtent): number {
  return placedY(0, extent);
}

/** The y of a grid line at `step` of the plot height (1 = the top line). */
export function gridY(step: number): number {
  return BAR_CHART.top + BAR_CHART.plot - step * BAR_CHART.plot;
}

/** `count` slots across the width: the gap gives way before the bars do, at most half a slot. */
function slots(count: number): { readonly width: number; readonly gap: number } {
  const n = Math.max(count, 1);
  const gap = Math.min(BAR_CHART.gap, BAR_CHART.width / n / 2);
  return { width: (BAR_CHART.width - gap * (n - 1)) / n, gap };
}

/** How tall `size` values, already placed, stand in the plot. */
const heightOf = (size: number, { min, max }: BarExtent): number =>
  (size / (max - min)) * BAR_CHART.plot;

/** A bar from zero to `value` at `x`: up for a positive, down for a negative, a stub for zero. */
function barAt(x: number, width: number, value: number, extent: BarExtent): BarRect {
  const zero = zeroY(extent);
  const height = Math.max(STUB, heightOf(Math.abs(value), extent));
  return { x, y: value < 0 ? zero : zero - height, width, height };
}

/**
 * The heights of the segments on one side of zero, from it outwards: each as its size says and at least
 * `STUB`, or an equal share of a stack with no room for that. What the short ones gain the tall ones
 * give, so the stack still ends where one bar of its sum does: at `STUB` too, or it would read as under zero.
 */
function segmentHeights(sizes: readonly number[], extent: BarExtent): readonly number[] {
  const heights = sizes.map((size) => heightOf(size, extent));
  const whole = Math.max(STUB, sum(heights));
  const least = Math.min(STUB, whole / sizes.length);
  if (heights.every((height) => height >= least)) return heights;
  const above = heights.map((height) => Math.max(0, height - least));
  const share = (whole - least * sizes.length) / (sum(above) || 1);
  return above.map((height) => least + height * share);
}

const sum = (values: readonly number[]): number => values.reduce((total, one) => total + one, 0);

/** A point's two stacked heights: its value above zero, if it has one, and what stands on it. */
function pairHeights(point: ChartPoint, extent: BarExtent): readonly [number, number] {
  const unit = extent.unit ?? 1;
  const second = Math.max(0, finiteOrNull(point.secondary) ?? 0);
  if (second === 0) return [0, 0];
  if ((finiteOrNull(point.value) ?? 0) <= 0) {
    return [0, segmentHeights([second * unit], extent)[0] ?? 0];
  }
  const [under = 0, over = 0] = segmentHeights(
    [positive(point.value, unit), second * unit],
    extent,
  );
  return [under, over];
}

/** One rect per point, oldest first; `null` where the value is unknown. */
export function barRects(
  points: readonly ChartPoint[],
  extent: BarExtent = barExtent(points),
): readonly (BarRect | null)[] {
  const { width, gap } = slots(points.length);
  return points.map((point, index) => {
    const value = placed(point.value, extent.unit ?? 1);
    if (value === null) return null;
    const x = index * (width + gap);
    const [height] = pairHeights(point, extent);
    if (height === 0) return barAt(x, width, value, extent);
    return { x, y: zeroY(extent) - height, width, height };
  });
}

/**
 * The second series' rect per point, stacked on the positive part of that point's bar (or on the
 * zero line); `null` where it is 0. Same scale as `barRects`, read against the same grid.
 */
export function secondaryRects(
  points: readonly ChartPoint[],
  extent: BarExtent = barExtent(points),
): readonly (BarRect | null)[] {
  const { width, gap } = slots(points.length);
  return points.map((point, index) => {
    const [under, height] = pairHeights(point, extent);
    if (height === 0) return null;
    return { x: index * (width + gap), y: zeroY(extent) - under - height, width, height };
  });
}

/**
 * n series over shared keys, side by side within each key's slot — every bar signed on its own,
 * so a negative in one series never hides another. `[series][key]`, `null` for a gap.
 */
export function groupedBarRects(
  keyCount: number,
  series: readonly ChartSeries[],
  extent: BarExtent = seriesExtent(series),
): readonly (readonly (BarRect | null)[])[] {
  const slot = slots(keyCount);
  const inner = Math.min(1, slot.width / Math.max(series.length, 1) / 4);
  const width = (slot.width - inner * (series.length - 1)) / Math.max(series.length, 1);
  return series.map((one, s) =>
    Array.from({ length: keyCount }, (_, k) => {
      const value = placed(one.values[k], extent.unit ?? 1);
      const x = k * (slot.width + slot.gap) + s * (width + inner);
      return value === null ? null : barAt(x, width, value, extent);
    }),
  );
}

/**
 * n series over shared keys in ONE bar per key, each segment on the ones before it: gains stack up
 * from zero, losses down. `[series][key]`. `null` where there is nothing to draw: a gap, which adds
 * nothing to what sits above it (the table names it), and a zero, but for a key whose known values
 * are all zero: that is one stub, on its first series, so it does not read as unknown.
 */
export function stackedBarRects(
  keyCount: number,
  series: readonly ChartSeries[],
  extent: BarExtent = stackedExtent(series),
): readonly (readonly (BarRect | null)[])[] {
  const { width, gap } = slots(keyCount);
  const zero = zeroY(extent);
  const columns = Array.from({ length: keyCount }, (_, k) => {
    const x = k * (width + gap);
    const values = series.map((one) => finiteOrNull(one.values[k]));
    const rects = values.map((): BarRect | null => null);
    if (!values.some(Boolean)) {
      const first = values.indexOf(0);
      if (first !== -1) rects[first] = barAt(x, width, 0, extent);
      return rects;
    }
    // By the value given, never the one placed: that can round to zero beside a far larger one.
    for (const sign of [1, -1]) {
      const side = [...values.keys()].filter((s) => Math.sign(values[s] ?? 0) === sign);
      const sizes = side.map((s) => Math.abs(placed(values[s], extent.unit ?? 1) ?? 0));
      const heights = segmentHeights(sizes, extent);
      let from = 0;
      for (const [i, s] of side.entries()) {
        const height = heights[i] ?? 0;
        rects[s] = { x, y: sign === 1 ? zero - from - height : zero + from, width, height };
        from += height;
      }
    }
    return rects;
  });
  return series.map((_, s) => columns.map((column) => column[s] ?? null));
}
