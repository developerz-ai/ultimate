// Carries an older app's `.gitignore` to the 31.28.0 scaffold's: the line that keeps an
// `x repro --bundle` file — redacted, but meant for an issue, never the repository — out of a
// commit. Idempotent; an app that already ignores `repro/` whole is left alone, and a later `!`
// negation is reported (`gitignore-line.ts`).

import type { Codemod } from './codemod';
import { gitignoreLine } from './gitignore-line';

/** The line, as `x new`'s `.gitignore` (`templates/scaffold-repo.ts`) writes it. */
export const REPRO_BUNDLE_IGNORE = 'repro/bundle-*.json';

export const codemod: Codemod = {
  id: 'repro-gitignore',
  since: '31.28.0',
  summary: `.gitignore gains ${REPRO_BUNDLE_IGNORE}: an x repro --bundle file is for an issue, never a commit`,
  run: gitignoreLine({
    line: REPRO_BUNDLE_IGNORE,
    paths: [
      new Set([REPRO_BUNDLE_IGNORE, `/${REPRO_BUNDLE_IGNORE}`]),
      new Set(['repro/', '/repro/']),
    ],
    stays: 'the bundles stay visible to commits',
  }),
};
