// How much slower a reader gets as its input grows. CPU time of this thread, not the wall clock (but
// on Windows, `cpuClockOf`): a runner that gives the core to another process charges it nothing here.
// Every verdict is a RATIO between two sizes 16 apart, so a slow machine moves both sides and the
// answer stays.

/** `n` characters or a little more, whole pumps only. */
export type Build = (n: number) => string;

export interface Shape {
  readonly label: string;
  readonly build: Build;
}

export type Run = (text: string) => unknown;

/** The CPU this thread has used, in milliseconds. A seam, so a test can count steps instead. */
export type CpuClock = () => number;

const kernelCpu: CpuClock = () => {
  // The kernel adds a running thread's time up at its tick, so on its own the next line answers in
  // steps of 1 to 4 ms. Asking for the whole process first makes it add this thread's up to now:
  // 0.04 ms of work read 0 or 1 without this line, and 0.040 to 0.061 with it.
  process.cpuUsage();
  const { user, system } = process.threadCpuUsage();
  return (user + system) / 1000;
};

/**
 * Windows adds a thread's time up at its tick too, and nothing here makes it do so sooner: 0.05 ms of
 * work read 0 on CI. The elapsed clock stands in, and it also counts what other processes took: on a
 * busy Windows machine a slow reader can be missed, so the verdict to trust is another platform's.
 */
export const cpuClockOf = (platform: string): CpuClock =>
  platform === 'win32' ? () => performance.now() : kernelCpu;

export const threadCpu: CpuClock = cpuClockOf(process.platform);

/** Two sizes this far apart decide. */
export const SPAN = 16;
/**
 * Linear reads as 16 between them, and up to about 24 once the input leaves a CPU cache;
 * `n log n` as 21, `n^1.5` as 64, `n^2` as 256.
 */
export const LINEAR_CEILING = 32;
/**
 * Every shape climbs these first, each 1.4 times the last until a pump of a dozen characters has
 * repeated twenty times. What they look for is a pattern that doubles per repeat: a millisecond at
 * nineteen of them, a second at thirty. The last is for a cube, whose next size would take minutes.
 */
const LOW_STEP = 1.4;
const LOW_RUNGS = [16, 22, 31, 43, 60, 84, 118, 165, 231, 640] as const;
/** Below this length only that is asked: a square over 200 characters is nothing yet. */
const SHORT = 300;
/** From one rung to the next a cube is 2.7, and what doubles per repeat 40 by its first millisecond. */
const EXPLODES = 16;
/** Slow beyond what a pause or a slow spell makes of a reader: one such round is enough. */
const HOPELESS_MS = 400;
const FORGETS_MS = 50;
/** Then one longer reading, which finds a suspect wherever the work is done a character at a time. */
const FIRST_SIZE = 4096;
/** The few worth a second look are read this long, enough to outgrow a fixed cost per call. */
const LONG_SIZE = 32_768;
const BLOWN_MS = 40;
/** A reader this many shapes are proven slow on is broken: the rest of them only cost minutes. */
const FOUND_ENOUGH = 3;
/** The same question asked over four times the input: linear is 4, `n^1.5` is 8, `n^2` is 16. */
const STEP = 4;
const STEP_CEILING = 5.6;
/** Below this a reading is mostly its own fixed cost, and nothing a caller could be held up by. */
const FLOOR_MS = 1;
/** The first readings are taken once, so they name suspects, never findings. */
const SUSPECT_RATIO = 24;
const SUSPECTS_KEPT = 5;
const REPEATS = 5;
/** This slow three times over is no pause: the other readings would only cost seconds. */
const SURELY_SLOW_MS = 100;
const SURELY_AFTER = 3;
/** Past this, growth is judged against shorter inputs first: a longer one costs a slow reader seconds. */
const FURTHER_MS = 60;
/**
 * Over `SPAN` and `STEP` together linear is 64, `n^1.5` 512 and `n^2` 4,096. A cache left on the way
 * adds its factor once, however many sizes lie behind it. On a loaded machine one reading of a linear
 * page reader went up to 301, so no single round decides (`ROUNDS`).
 */
const FAR_CEILING = 256;
/** A finding is one in every round, each at lengths of its own. */
const ROUNDS = [0, 0.25, 0.125] as const;
/** The clock ticks in microseconds: a cost below a few of them is not a divisor. */
const CLOCK_FLOOR_MS = 0.003;

export interface Growth {
  readonly shape: Shape;
  /** Characters of the slow input, and its CPU milliseconds. */
  readonly size: number;
  readonly ms: number;
  /** `ms` over the cost of a shorter input: `SPAN` times, or `LOW_STEP` for a text under `SHORT`. */
  readonly ratio: number;
}

export interface Reading {
  readonly shapes: number;
  /** Every shape that grew faster than linear, slowest first. */
  readonly found: readonly Growth[];
}

export interface MeasureOptions {
  /** The longest input the reader is ever handed. */
  readonly limit: number;
  readonly clock?: CpuClock;
  /** Makes the engine forget which patterns it gave up. A seam beside the clock, for the same tests. */
  readonly forget?: () => Promise<void>;
}

/**
 * Drops the engine's compiled code, and with it what it knew of a pattern: 917 ms again where the
 * reading before had cost 0.02. The engine does it once idle, so the caller's turn has to end.
 */
const forgetPatterns = async (): Promise<void> => {
  // JavaScriptCore can discard the shrink if a collection is still active when it runs.
  Bun.gc(true);
  Bun.shrink();
  await Bun.sleep(FORGETS_MS);
};

/** One reading. The text is built and flattened first: `repeat` answers a rope, joined on first read. */
async function once(run: Run, text: string, clock: CpuClock): Promise<number> {
  text.charCodeAt(text.length - 1);
  const from = clock();
  try {
    const answer = run(text);
    if (answer instanceof Promise) await answer;
  } catch {
    // A refusal is an answer, and what it cost to reach is the question.
  }
  return clock() - from;
}

/**
 * The least of several readings: everything a busy machine adds is on top of the real cost. Each is
 * a length not read before, a little off `size`, because the engine keeps the last match of a text
 * and a reader may keep a table of answers — the second reading of one text can cost nothing.
 * `between`, a part of the way from one length to the next, is for the same size asked about again.
 */
async function least(
  run: Run,
  shape: Shape,
  size: number,
  limit: number,
  clock: CpuClock,
  between = 0,
): Promise<number> {
  let best = Number.POSITIVE_INFINITY;
  const room = Math.max(1, Math.floor(size / 64));
  // Over it, unless the reader would refuse the longer text unread, or never come back from it.
  const step = size >= SHORT && size + REPEATS * room <= limit ? room : -room;
  for (let turn = 1; turn <= REPEATS; turn += 1) {
    const text = shape.build(Math.max(1, Math.floor(size + (turn + between) * step)));
    best = Math.min(best, await once(run, text, clock));
    if (turn >= SURELY_AFTER && best > SURELY_SLOW_MS) break;
  }
  return best;
}

const over = (large: number, small: number): number => large / Math.max(small, CLOCK_FLOOR_MS);

/**
 * A step — a buffer outgrown, a cache left — costs once and reads as growth between two sizes, and
 * beside busy neighbours a cache costs more, for as long as they run. No one step of `STEP` tells it
 * from `n^1.5` then, so the verdict is the growth over all of them, up to four times as much input.
 * With no longer text to ask, this one is read again: a machine slow for one spell is not for two.
 *
 * A dear reader is asked for shorter texts first, and for the longest once.
 */
async function keepsGrowing(
  run: Run,
  { shape, size, ms, ratio }: Growth,
  limit: number,
  clock: CpuClock,
  between: number,
): Promise<boolean> {
  const longest = size * STEP;
  const dear = ms >= FURTHER_MS;
  if (dear || longest > limit) {
    const large = Math.min(ms, await least(run, shape, size, limit, clock, between + 0.5));
    const shorter = await least(run, shape, Math.ceil(size / STEP), limit, clock, between);
    if (over(large, shorter) < STEP_CEILING) return false;
    if (longest > limit) return true;
  }
  const far = dear
    ? await once(run, shape.build(longest), clock)
    : await least(run, shape, longest, limit, clock, between);
  // `ms / ratio` is what a `SPAN`th of the text cost.
  return over(far, ms) >= STEP_CEILING && over(far, ms / ratio) >= FAR_CEILING;
}

/**
 * Whether `shape` really grows faster than linear at `size`, asked again from scratch, and twice
 * more where the answer is yes: a reader the engine had not compiled yet, or a neighbour on the
 * machine, makes every reading of one spell dear, the longer ones most.
 */
async function judge(
  run: Run,
  shape: Shape,
  size: number,
  limit: number,
  clock: CpuClock,
): Promise<Growth | undefined> {
  let growth: Growth | undefined;
  for (const between of ROUNDS) {
    const ms = await least(run, shape, size, limit, clock, between);
    if (ms < FLOOR_MS) return undefined;
    const ratio = over(ms, await least(run, shape, Math.ceil(size / SPAN), limit, clock, between));
    if (ratio < LINEAR_CEILING) return undefined;
    growth = { shape, size, ms, ratio };
    if (!(await keepsGrowing(run, growth, limit, clock, between))) return undefined;
    // Anything quicker is asked again: a reader that costs a lot can still be linear, and a slow spell
    // multiplies what it costs.
    if (ms > HOPELESS_MS) return growth;
  }
  return growth;
}

/** What one shape cost at one size, and how that compares with a `SPAN`th of it. */
interface Glance {
  readonly shape: Shape;
  readonly size: number;
  readonly ms: number;
  readonly ratio: number;
}

/** One reading at `size` and one `SPAN` times shorter: the cheapest guess at how a shape grows. */
async function glance(run: Run, shape: Shape, size: number, clock: CpuClock): Promise<Glance> {
  const small = await once(run, shape.build(size / SPAN), clock);
  const ms = await once(run, shape.build(size), clock);
  return { shape, size, ms, ratio: over(ms, small) };
}

/**
 * Whether a short text really costs many times one a little shorter, asked again from scratch.
 *
 * After so many steps of backtracking the engine gives a pattern up and runs it another way from then
 * on: asked again it answers at once, as if a pause had made the first reading dear. By its cost alone
 * the two are not told apart: a pause in a gate's worker read 410 ms, and giving up a second on one
 * machine and under 380 ms on another. So the engine is made to forget (`forgetPatterns`), and what it
 * had given up is as dear as before. So is the next reading of anything, which compiles it all again:
 * the text one rung shorter, cheap or this rung had not been the first, is read for that.
 */
async function explodes(
  run: Run,
  { shape, size, ms: first, ratio: steep }: Glance,
  limit: number,
  clock: CpuClock,
  forget: () => Promise<void>,
): Promise<Growth | undefined> {
  const ms = await least(run, shape, size, limit, clock);
  if (ms < FLOOR_MS) {
    if (first < BLOWN_MS) return undefined;
    await forget();
    await once(run, shape.build(Math.ceil(size / LOW_STEP)), clock);
    const again = await once(run, shape.build(size), clock);
    return again < first / 2
      ? undefined
      : { shape, size, ms: Math.min(first, again), ratio: steep };
  }
  const ratio = over(ms, await least(run, shape, Math.ceil(size / LOW_STEP), limit, clock));
  if (ratio < EXPLODES) return undefined;
  // The five dear readings came before the five cheap ones, and so they do for a reader the engine was
  // still compiling. What explodes is no cheaper now, for a text a little longer than any of them.
  for (const longer of ms < BLOWN_MS ? [1, 2] : []) {
    const again = await once(run, shape.build(Math.min(limit, size + longer)), clock);
    if (again < ms / 2) return undefined;
  }
  return { shape, size, ms, ratio };
}

/** The first climb, over short texts: a finding where one was slow and proved so. */
async function climb(
  run: Run,
  shape: Shape,
  limit: number,
  clock: CpuClock,
  forget: () => Promise<void>,
): Promise<Growth | undefined> {
  let before = 0;
  for (const size of LOW_RUNGS) {
    if (size > limit) break;
    const ms = await once(run, shape.build(size), clock);
    const ratio = over(ms, before);
    before = ms;
    let growth: Growth | undefined;
    if (size >= SHORT) {
      if (ms > BLOWN_MS) growth = await judge(run, shape, size, limit, clock);
    } else if (ms > FLOOR_MS && ratio > EXPLODES) {
      growth = await explodes(run, { shape, size, ms, ratio }, limit, clock, forget);
    }
    if (growth !== undefined) return growth;
  }
  return undefined;
}

/** The most suspicious few: by how they grew, and by what they cost. */
const suspects = (seen: readonly Glance[]): readonly Glance[] => {
  const by = (key: 'ratio' | 'ms'): readonly Glance[] =>
    [...seen].sort((a, b) => b[key] - a[key]).slice(0, SUSPECTS_KEPT);
  const odd = seen.filter(({ ratio, ms }) => ratio > SUSPECT_RATIO && ms > FLOOR_MS);
  return [...new Set([...by('ratio'), ...by('ms'), ...odd])].sort((a, b) => b.ms - a.ms);
};

/**
 * Every shape through `run`, cheaply; then the suspects again, longer; then whatever still looks
 * wrong again from scratch, repeated. Only the last answer is a finding, and nothing is passed over
 * on a slow reading alone: one pause of the garbage collector looks the same.
 */
export async function measureGrowth(
  run: Run,
  shapes: readonly Shape[],
  { limit, clock = threadCpu, forget = forgetPatterns }: MeasureOptions,
): Promise<Reading> {
  const found: Growth[] = [];
  const enough = (): boolean => found.length >= FOUND_ENOUGH;
  const first = Math.min(limit, FIRST_SIZE);
  const seen: Glance[] = [];
  for (const shape of shapes) {
    if (enough()) break;
    const early = await climb(run, shape, limit, clock, forget);
    if (early !== undefined) {
      found.push(early);
      continue;
    }
    const look = await glance(run, shape, first, clock);
    const growth = look.ms > BLOWN_MS ? await judge(run, shape, first, limit, clock) : undefined;
    if (growth === undefined) seen.push(look);
    else found.push(growth);
  }
  const long = Math.min(limit, LONG_SIZE);
  for (const { shape, ms, ratio } of suspects(seen)) {
    if (enough()) break;
    // What is already slow and already steep needs no longer input to say so.
    const steep = ratio > LINEAR_CEILING && ms > FLOOR_MS;
    let growth = steep ? await judge(run, shape, first, limit, clock) : undefined;
    if (growth === undefined && (await glance(run, shape, long, clock)).ratio >= SUSPECT_RATIO) {
      growth = await judge(run, shape, long, limit, clock);
    }
    if (growth !== undefined) found.push(growth);
  }
  return { shapes: shapes.length, found: found.sort((a, b) => b.ms - a.ms) };
}
