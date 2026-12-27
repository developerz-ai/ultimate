// What may be told of a run in an issue, which everybody reads: its last lines, its failing tests and
// its findings, each without the credentials the run printed. The one door for the scripts that file
// one (`flake-hunt-round.ts`, `compat-part.ts`); what is a credential, `verify-stalled-redact.ts` says.

import { redactUrlPassword } from '@ultimat3/core';
import {
  holdsKnownSecret,
  lineAsShown,
  redactedText,
} from '../../packages/cli/src/verify-stalled-redact';
import { type FailedTest, failedTests } from '../flake-hunt-parse';
import type { Finding } from './log';

/** The last `lines` of `output`. All of it is cut first: half of a credential is what no rule knows. */
export const issueTail = (output: string, lines: number): string =>
  redactedText(output).split('\n').slice(-lines).join('\n');

/**
 * A title or a file: source, and a name to search for. One title in five hundred here reads like a
 * secret (`id-token: write …`), so it loses a URL's password, and is cut as output is where it holds a
 * value this process knows as one.
 */
const issueName = (name: string): string =>
  holdsKnownSecret(name) ? redactedText(name) : redactUrlPassword(name);

/**
 * The failing tests `output` names. They are read out of it as it was printed, for a line that hides
 * the rest would hide who failed.
 */
export function issueFailures(output: string): readonly FailedTest[] {
  const failed = failedTests(output);
  if (failed.length === 0) return failed;
  const asShown = lineAsShown(output, redactedText(output));
  return failed.map((one) => ({
    file: issueName(one.file),
    test: issueName(one.test),
    excerpt: one.excerpt.split('\n').map(asShown).join('\n'),
  }));
}

/** A finding of the run's own document, each field cut as output is: a check may quote what was printed. */
export const issueFinding = ({ code, cause, fix }: Finding): Finding => ({
  code: redactedText(code),
  cause: redactedText(cause),
  fix: redactedText(fix),
});
