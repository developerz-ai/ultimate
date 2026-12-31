// What may be told of a run in an issue, which everybody reads: its last lines, its failing tests and
// its findings, each without the credentials the run printed. The one door for the scripts that file
// one (`flake-hunt-round.ts`, `compat-part.ts`); what is a credential, `verify-stalled-redact.ts` says.

import { existsSync } from 'node:fs'; // why: Bun has no synchronous existence check.
import { redactUrlPassword } from '@ultimat3/core';
import {
  holdsKnownSecret,
  lineAsShown,
  redactedText,
} from '../../packages/cli/src/verify-stalled-redact';
import { type FailedTest, failedTests, fileSections } from '../flake-hunt-parse';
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
 *
 * Cut one test file at a time: a value left open hides the rest of what ITS file printed, up to the
 * header of the next file that is in `root`. A line of the value itself may read like a header, and
 * names no file of the tree. Cut as one text, a suite of thousands of files showed no failure at all,
 * for one of them always prints a line that reads like an open value.
 */
export const issueFailures = (output: string, root: string): readonly FailedTest[] => {
  const isTest = (file: string): boolean => existsSync(`${root}/${file}`);
  return fileSections(output, isTest).flatMap((section, at) => {
    // In front of the first file of the tree any header names one: no failure goes unnamed.
    const failed = failedTests(section, at === 0 ? undefined : isTest);
    if (failed.length === 0) return [];
    const asShown = lineAsShown(section, redactedText(section));
    return failed.map((one) => ({
      file: issueName(one.file),
      test: issueName(one.test),
      excerpt: one.excerpt.split('\n').map(asShown).join('\n'),
    }));
  });
};

/** A finding of the run's own document, each field cut as output is: a check may quote what was printed. */
export const issueFinding = ({ code, cause, fix }: Finding): Finding => ({
  code: redactedText(code),
  cause: redactedText(cause),
  fix: redactedText(fix),
});
