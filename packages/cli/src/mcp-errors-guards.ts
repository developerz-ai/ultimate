// `errors.explain`'s rows for an app's guards and `guards/shipped.json` — the guard family, split
// out of `mcp-errors.ts` under the 500-line ceiling. Spread into `CLI_FIXES` there, whose
// `Record<CliErrorCode, string>` is still what makes a code without a row a build error.

import type { CliErrorCode } from './error-codes';

export const GUARDS_FIXES = {
  // The app's own guards. All three are reported by the gate and by nothing else, so the runnable
  // half is the gate — the narrowing behind the `#` is the edit, because only the finding knows
  // which file in `guards/` is the one to open.
  X_GUARD_INVALID: 'x verify --json   # then export a `guard` from the file the finding names',
  X_GUARD_FAILED: 'x verify --json   # the cause carries the throw the guard raised, verbatim',
  X_GUARD_FINDING_INVALID:
    'x verify --json   # then give the finding an X_ code, a cause and a fix naming a command',
  X_GUARD_BUILT_IN:
    'x verify --only boundaries --json   # set its severity in guards/shipped.json, or generate an app guard under another name',
  // An allow row is an edit to one file, so the edit leads (`fix-sequence.ts`), then the step.
  X_GUARD_ALLOW_INVALID:
    'edit guards/shipped.json — repair the row the cause names in place: a glob that names an existing path, and a "why", e.g. "allow": { "raw-colour": [{ "glob": "apps/web/legacy/**", "why": "vendored markup" }] }; then x verify --only boundaries --json',
  X_GUARD_ALLOW_STALE:
    "edit guards/shipped.json — delete the allow row whose glob the cause names, or point that glob at the file's new path; then x verify --only boundaries --json",
} as const satisfies Partial<Record<CliErrorCode, string>>;
