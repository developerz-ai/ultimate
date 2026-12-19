// The X_* codes of an app's guards and the shipped ones it opts into (`guards/`,
// `guards/shipped.json`) — split out of `error-codes.ts` at its 500-line ceiling, as
// `error-codes-shot.ts` was. `error-codes.ts` folds these into the CLI's one owned union and
// registers them in its one call; nothing else imports this file.

/** Codes the `boundaries` step's guard runner and `x g guard` declare and own. */
export const CLI_GUARDS_ERROR_CODES = [
  // The three ways an app's own guard can fail to be one. A guard is the app's convention made
  // into a build error, so a guard the gate cannot trust has to be a finding rather than a skip:
  // an app that believes its rule is enforced and is not is worse off than one with no rule.
  'X_GUARD_INVALID',
  'X_GUARD_FAILED',
  'X_GUARD_FINDING_INVALID',
  'X_GUARD_BUILT_IN',
  // `guards/shipped.json`'s `allow` rows: one the gate cannot read, one that excuses nothing.
  'X_GUARD_ALLOW_INVALID',
  'X_GUARD_ALLOW_STALE',
] as const;

export type CliGuardsErrorCode = (typeof CLI_GUARDS_ERROR_CODES)[number];

/** Their titles, typed over the list above so a code without one is a build error. */
export const CLI_GUARDS_ERROR_TITLES: Readonly<Record<CliGuardsErrorCode, string>> = {
  X_GUARD_INVALID: 'a file in guards/ exports no usable guard',
  X_GUARD_FAILED: 'an app guard threw instead of returning findings',
  X_GUARD_FINDING_INVALID: "an app guard's finding breaks the error contract",
  X_GUARD_BUILT_IN: 'x g guard named a shipped guard',
  X_GUARD_ALLOW_INVALID: 'a guards/shipped.json allow row is malformed',
  X_GUARD_ALLOW_STALE: 'a guards/shipped.json allow row matches no file',
};
