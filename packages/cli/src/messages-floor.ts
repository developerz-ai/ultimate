// The suite floor's rows of the CLI catalog (`messages.ts` composes them): why a step ran no
// check, and the strict-floor notices. Data only — `msg()` is the one lookup.

export const FLOOR_MESSAGES = {
  // One line per step that ran no check (`verify-skip-reason.ts`), under the step table.
  'cli.verify.skip.line': 'skipped: {step} — {reason}',
  'cli.verify.zeroChecksFailed': 'failed: {step} — {reason}',
  'cli.verify.skip.noTypedFiles': 'no *.{type}.test.ts file in this tree',
  'cli.verify.skip.noEval': 'not an app root, and no *.eval.test.ts file',
  'cli.verify.skip.noApp': 'no {file} here, so there is no app to load',
  'cli.verify.skip.noPackages': 'no workspace package under packages/',
  'cli.verify.skip.noManifest': 'no {file} committed, so there is no contract to diff',
  'cli.verify.skip.noRoadmap': 'no {file} here',
  'cli.verify.skip.nothing': 'the step found nothing to check here',
  // One line per step `localOnly` left out of a CI run (`verify-local-only.ts`): coverage it omits.
  'cli.verify.localOnly.line': 'left out in CI: {step} — {reason}',
  // Under `"strict": false`, the written opt-out: a warning on every run, never red.
  'cli.verify.unwaived':
    'not strict: {names} ran no check here — give each a suite, or a "skip" why in x.verify.json, then delete "strict": false',
  // A `skip` why over a step that ran: the reason is stale, and only a commit can drop it.
  'cli.verify.waiverStale': 'x.verify.json "skip" excuses {step}, which ran here — drop its entry',
  // A `skip` why for a framework-repository step in an app (`verify-framework-only.ts`): it never
  // runs here, so the why excuses nothing.
  'cli.verify.waiverNotApplicable':
    'x.verify.json "skip" excuses {step}, a framework-repository step an app never runs — drop its entry',
} as const;
