// major 32: `repo-unbounded` gates in every app, not only in one scaffolded from 31.23 on. The
// report-only forms an older app held — the `"warning"` row `vendored-guards` wrote for it, or a
// vendored copy with `severity: 'warning'` — are lifted as `motion-guards-error` lifts its three.

import type { Codemod } from './codemod';
import { liftToError } from './guards-lift';

export const codemod: Codemod = {
  id: 'repo-unbounded-error',
  since: '32.0.0',
  summary:
    'repo-unbounded gates in every app: its warning row or report-only vendored copy is lifted, as a bare .all() past one page now refuses',
  run: liftToError(['repo-unbounded']),
};
