// `@ultimat3/entity/internal/memory-tx` — whether a memory transaction's root is still open, for
// `@ultimat3/action`'s settle scope, and for `@ultimat3/query` what a finished transaction drops and
// whose rows a cache fill may read.
//
// INTERNAL and a leaf on purpose: the barrel is an app's, and `/adapter` (the driver kit) put ten
// modules into every role's serve graph; this costs one.

export { forgetPreloaded } from './jit-preload';
export { memoryTxOpen } from './memory-journal';
export {
  answered,
  cacheFill,
  type Moment,
  madeHere,
  mayFill,
  momentNow,
  usedFrom,
} from './preload-freshness';
