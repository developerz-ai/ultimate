// `app.config.ts` imports what no install wrote — before `bun install`, most often. Raw, Bun's
// ResolveMessage reached every reader of the config (`x g job`, each boot) as `X_CLI_UNEXPECTED`.

import { UltimateError } from '@ultimat3/core';
import type { UnresolvedImport } from './app-load-unresolved';

/**
 * The config's import, told as the app scan tells an app module's (`unresolvedImport`): the same
 * cause clause and the same fix, so the config is not a second answer to one condition.
 */
export class AppConfigImportUnresolvedError extends UltimateError {
  constructor(input: { config: string; at: string | undefined; found: UnresolvedImport }) {
    const { config, at, found } = input;
    const where = at === undefined || at === config ? config : `loading ${config}, ${at}`;
    super({
      code: 'X_APP_IMPORT_UNRESOLVED',
      cause: `${where} imports ${found.missing}`,
      fix: found.fix,
      meta: { specifier: found.specifier },
    });
  }
}
