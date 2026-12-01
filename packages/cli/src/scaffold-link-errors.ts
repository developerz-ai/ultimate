// `X_SCAFFOLD_LINK_CONFLICT`, thrown by `link-fixture.ts`: a test fixture's link path already
// holds something that is not the link it would make. Declared here, beside the code's other
// registrations, because the fixture that throws it does not ship.

import { UltimateError } from '@ultimat3/core';
import { quoteArg } from './shell-quote';

/** The path holds an entry that is not a link to the fixture's target. */
export class ScaffoldLinkConflictError extends UltimateError {
  constructor(input: { readonly path: string; readonly target: string; readonly found: string }) {
    super({
      code: 'X_SCAFFOLD_LINK_CONFLICT',
      cause: `a fixture links ${input.path} to ${input.target}, and that path already holds ${input.found}`,
      fix: `rm -rf ${quoteArg(input.path)}   # then rerun the test that set the fixture up`,
    });
  }
}
