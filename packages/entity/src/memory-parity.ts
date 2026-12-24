// Single responsibility: the ONE switch for what the memory driver does where Postgres would have
// refused or changed rows and it did not. `'warn'` keeps the old answer and says so once; `'strict'`
// gives Postgres' answer.
//
// The cases: a duplicate under a partial unique index, a statement after a failed one in the same
// transaction, a deleted parent's children. A unit suite green over any of these was proving a write
// production refuses.

import { logger } from '@ultimat3/core';

export type MemoryParity = 'warn' | 'strict';

/**
 * `'warn'` through 33.x: `'strict'` can turn an app's green unit test red, which waits for the
 * major (`wiki/Stability.md`). On `next` this constant becomes `'strict'` and nothing else moves.
 */
export const DEFAULT_MEMORY_PARITY: MemoryParity = 'warn';

let parity: MemoryParity = DEFAULT_MEMORY_PARITY;

/**
 * For every memory repository and transactor of the process, the default driver included. Answers
 * the previous setting, so a test that changes it can put it back.
 */
export const setMemoryParity = (next: MemoryParity): MemoryParity => {
  const previous = parity;
  parity = next;
  return previous;
};

export const isStrictParity = (): boolean => parity === 'strict';

/** The one log message this writes: a subscriber matches `log.record`'s `message` against it. */
export const MEMORY_PARITY = 'entity.memory.parity';

export interface Divergence {
  /** The code the same write answers on Postgres; absent where it changes other rows instead. */
  readonly code?: string;
  readonly entity: string;
  /** The constraint, key or transaction: one line per subject per process. */
  readonly subject: string;
  readonly cause: string;
  readonly fix: string;
}

const noted = new Set<string>();
const keyOf = ({ entity, subject }: Pick<Divergence, 'entity' | 'subject'>): string =>
  JSON.stringify([entity, subject]);

/** Test seam: every subject warns again. */
export const resetMemoryParityWarnings = (): void => noted.clear();

/** Asked before work done only to find a divergence nobody would be told of again. */
export const isNoted = (entity: string, subject: string): boolean =>
  noted.has(keyOf({ entity, subject }));

export const noteDivergence = (divergence: Divergence): void => {
  const key = keyOf(divergence);
  if (noted.has(key)) return;
  noted.add(key);
  logger.warn(MEMORY_PARITY, { ...divergence });
};

/** What every divergence's fix ends with: how to see the failure itself, today. */
export const STRICT_HINT =
  "setMemoryParity('strict')   # from @ultimat3/entity, in the test preload: the memory driver then answers as Postgres does";
