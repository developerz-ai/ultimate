// @ultimat3/action's SERVER-ONLY codes and their titles, registered at import: raised where a
// response is built, never by the typed client and never on a page. Kept out of
// `error-titles.ts`, which every island that imports the barrel carries; imported bare by the
// classes that throw them, and listed in `sideEffects`.

import { registerErrorCodes } from '@ultimat3/core/page';

export const ACTION_SERVER_ERROR_TITLES: Readonly<Record<string, string>> = {
  X_ACTION_DOWNLOAD_INVALID: 'a native download answered a file the framework will not send',
};

registerErrorCodes(
  Object.fromEntries(
    Object.entries(ACTION_SERVER_ERROR_TITLES).map(([code, title]) => [code, { title }]),
  ),
  { owner: 'framework' },
);
