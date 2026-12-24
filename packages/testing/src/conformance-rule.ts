// A rule a conformance suite gained in a minor meets what apps wrote and proved before it existed: it
// is said as a test warning, and fails only where the proof is strict: this repository, and
// everywhere from the next major (`test-proof.ts`). A rule the last major shipped always fails.

import { renderThrowable, stringField } from '@ultimat3/core';
import { isStrictProof, TEST_PROOF_ENV } from './test-proof';
import { warnTest } from './test-warning';

const SHOWN_CHARS = 240;

/** What the check found, as one plain line: an assertion's message is a coloured diff. */
const found = (error: unknown): string => {
  const text = Bun.stripANSI(stringField(error, 'message') ?? renderThrowable(error));
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > SHOWN_CHARS ? `${line.slice(0, SHOWN_CHARS)}…` : line;
};

export interface ConformanceSuite {
  /** The export an app hands to `behavesLike`. */
  readonly name: string;
  /** Its `sharedExamples` name, which finds its tests by `-t`. */
  readonly examples: string;
  /** What it holds to the rules, in a word: `driver`, `disk`, `step store`. */
  readonly subject: string;
}

export async function holdTo(
  suite: ConformanceSuite,
  rule: { readonly name: string; readonly addedInMinor?: true | undefined },
  run: () => Promise<void>,
): Promise<void> {
  if (rule.addedInMinor !== true || isStrictProof()) return run();
  try {
    await run();
  } catch (error) {
    warnTest({
      cause: `${suite.name}: this ${suite.subject} breaks "${rule.name}", a rule it is red on from the next major: ${found(error)}`,
      fix: `${TEST_PROOF_ENV}=strict bun test -t 'behaves like ${suite.examples}'   # shows the whole difference; change the ${suite.subject} until it is green`,
    });
  }
}
