// major 32: `motion-adapter`, `raw-frame-loop` and `effect-without-fallback` gate in every app, not
// only in one `x new` wrote. A `warning` row for one goes (the guard's own severity is `error`
// now); a vendored copy that is a form a release shipped is deleted, an edited one loses only the
// report-only line. An `error` or `off` row is the app's own choice and stays.

import type { Codemod } from './codemod';
import { liftToError } from './guards-lift';

const GUARDS = ['effect-without-fallback', 'motion-adapter', 'raw-frame-loop'] as const;

export const codemod: Codemod = {
  id: 'motion-guards-error',
  since: '32.0.0',
  summary:
    'motion-adapter, raw-frame-loop and effect-without-fallback gate in every app: a warning row or report-only vendored copy is lifted',
  run: liftToError(GUARDS),
};
