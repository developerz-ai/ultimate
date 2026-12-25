// 33.4.0: the warning `x dev` prints for its development viewer is true in an app that has a sign-in
// page too. The line `x new` wrote said "because this app has no sign-in page yet", also after
// `x g sign-in --password` had written one. Carried across so the file stays `x new`'s own: the swap
// `x g sign-in --oidc` makes replaces only a file nobody edited.

import type { Codemod } from './codemod';
import { editSnippets } from './engine-edits';

const AUTHENTICATOR = 'apps/web/app/auth/authenticator.ts';

/** What the line said, and what it says: its test runs the pair backwards over today's template. */
export const VIEWER_CAUSE = {
  from: 'falls back to dev-actor.ts in development, because this app has no sign-in page yet',
  to: 'falls back to dev-actor.ts in development, whether or not this app has a sign-in page',
  // A log line: an app that worded it itself keeps its words, and nobody is asked about it.
  optional: true,
} as const;

export const codemod: Codemod = {
  id: 'dev-viewer-cause',
  since: '33.4.0',
  summary: `${AUTHENTICATOR}: the development viewer's warning no longer says the app has no sign-in page`,
  run: (app) => editSnippets(app, AUTHENTICATOR, [VIEWER_CAUSE]),
};
