// The simulator's one source of chance: a seeded stream (mulberry32), split by label so a draw
// added to the program generator never moves a pick of the schedule.

import { fnv1a } from '@ultimat3/core';

export interface SimRandom {
  /** A whole number in [0, below). */
  int(below: number): number;
  chance(probability: number): boolean;
  pick<const T>(from: readonly [T, ...T[]]): T;
  /** `Math.random`'s shape: what replaces it for the length of a run. */
  unit(): number;
}

export function simRandom(seed: number, label: string): SimRandom {
  let state = (fnv1a(`${label}:${seed}`) ^ seed) >>> 0;
  const unit = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
  const int = (below: number): number => Math.floor(unit() * below);
  return {
    unit,
    int,
    chance: (probability) => unit() < probability,
    pick: (from) => from[int(from.length)] ?? from[0],
  };
}
