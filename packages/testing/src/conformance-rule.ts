// A rule a conformance suite gained in a minor meets what apps wrote and proved before it existed: it
// is said as a test warning, and fails only where the proof is strict: this repository, and
// everywhere from the next major (`test-proof.ts`). A rule the last major shipped always fails.

// why: Bun ships no path API; the file is told relative to the run's own directory.
import { relative, sep } from 'node:path';
import { renderThrowable, stringField } from '@ultimat3/core';
import { rerunArg } from './rerun-arg';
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

export interface ConformanceRule<TSubject> {
  readonly name: string;
  readonly addedInMinor?: true | undefined;
  run(subject: TSubject): Promise<void>;
}

/** `@ultimat3/cli`'s own is of this tier, out of reach: a pasted path has one separator everywhere. */
const toPosix = (path: string): string => path.replaceAll(sep, '/');

/** `Bun.main` is the test file whose tests are running, in a run of many files too. */
const thisFile = (): string => toPosix(relative(process.cwd(), Bun.main));

export async function holdTo<TSubject>(
  suite: ConformanceSuite,
  rule: ConformanceRule<TSubject>,
  subject: () => TSubject | Promise<TSubject>,
): Promise<void> {
  // Before the rule is softened: a subject that cannot be built broke no rule, and is red under each.
  const built = await subject();
  if (rule.addedInMinor !== true || isStrictProof()) return rule.run(built);
  try {
    await rule.run(built);
  } catch (error) {
    const file = thisFile();
    warnTest({
      cause: `${suite.name} in ${file}: this ${suite.subject} breaks "${rule.name}", a rule it is red on from the next major: ${found(error)}`,
      fix: `${TEST_PROOF_ENV}=strict bun test ${rerunArg(file)} -t 'behaves like ${suite.examples}'   # shows the whole difference; change the ${suite.subject} until it is green`,
    });
  }
}
