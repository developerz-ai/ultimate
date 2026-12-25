// The titles of the codes a page constructs, registered at import: every island with a typed call
// carries them. All others are `error-titles-server.ts`'s: a refusal the SERVER raised
// brings its own title in the answer (core's `remoteTitleOf`), so a page needs no copy of it (#1891).
//
// Listed in `sideEffects`, and imported bare by `errors-client.ts`, which is therefore free of any.

import { registerErrorCodes } from '@ultimat3/core/page';

/**
 * `X_INPUT_INVALID` is raised by a server and is here all the same: a live query's refusal comes over
 * the socket as a code with no title (`@ultimat3/realtime`'s `client-frames.ts`).
 */
export const ACTION_ERROR_TITLES: Readonly<Record<string, string>> = {
  X_INPUT_INVALID: 'input failed schema validation',
  X_CONTRACT_DRIFT: 'client and server disagree about the contract',
  X_ACTION_HTTP_PATH_INVALID: "an action's pinned http.path is not a valid path or :param template",
};

// One unconditional call: a presence guard would turn "another package claims one of these codes"
// from an X_ERROR_CODE_DUPLICATE at import into whichever module loaded first deciding the title.
registerErrorCodes(
  Object.fromEntries(Object.entries(ACTION_ERROR_TITLES).map(([code, title]) => [code, { title }])),
  { owner: 'framework' },
);
