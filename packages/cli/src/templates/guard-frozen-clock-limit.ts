// The `frozen-clock-limit` guard: a test never limits a difference of two `Date.now()` on a clock it
// does not move. The preload freezes that clock, so the difference is 0 and the assertion passes
// whatever it was to guard. Its scanner is `guard-frozen-clock-limit-scan.ts`, carried as text.

// why: a template is built synchronously, and Bun reads a file only asynchronously.
import { readFileSync } from 'node:fs';
import { guardCode } from './guard';
import { frozenClockLimitTest } from './guard-frozen-clock-limit-test';
import type { GeneratedFile } from './naming';

/** Derived from the guard's name, never a literal: an `X_*` literal here is a FRAMEWORK code. */
const NAME = 'frozen-clock-limit';
const CODE = guardCode(NAME);

const SCAN = readFileSync(
  new URL('./guard-frozen-clock-limit-scan.ts', import.meta.url),
  'utf8',
).trimEnd();

const source =
  (): string => `// frozen-clock-limit: a test puts no upper limit on a difference of two \`Date.now()\`.
// \`x verify\` discovers every file in \`guards/\` and runs its \`guard\` inside the \`boundaries\`
// step — nothing registers this file, so nothing can forget to. A shipped.json "off" row drops it.
//
// Why: \`@ultimat3/testing/preload\` freezes \`Date\` in every test. \`Date.now() - started\` is 0 until
// the test moves that clock, so \`expect(Date.now() - started).toBeLessThan(2_000)\` passes with the
// promise it guards broken, and an error message that states it says 0 ms.
// Read: every \`*.test.ts\` and \`*.test.tsx\` under apps/ and packages/, for \`Date.now() - <name>\`
// where the name was last bound to \`Date.now()\`, a difference of two such names, or a name holding
// either, under \`toBeLessThan\`, \`not.toBeGreaterThan\`, \`<\`, an \`if (… >\`, or inside an error's
// text. Right, and never listed: an exact value, a date in the past.
// Left alone: a file with a call that moves the clock (\`advanceClock\`, \`clock.set\`, fake timers),
// for the text does not say which of its limits are on that; the block \`using _ = realClock()\`
// stands in, and a file that takes the real clock any other way; a call of \`page.evaluate\`, on the
// browser's clock. Not read: a limit written before the difference (\`5 > took\`), a start kept in a
// property, a difference a function returns.

import type { Finding, Guard, GuardSources } from '@ultimat3/cli';

/** The app owns the codes its own conventions raise — this one is named for the guard. */
const CODE = '${CODE}';

export interface TestFile {
  /** App-root-relative POSIX path, so the finding names the file an author opens. */
  readonly path: string;
  readonly source: string;
}

${SCAN}

/** Pure — the caller does the I/O — so the rule is testable without a filesystem. */
export function frozenClockLimits(
  files: readonly TestFile[],
  memo?: GuardSources['memoBlank'],
): readonly Finding[] {
  const findings: Finding[] = [];
  for (const file of files) {
    let line = 1;
    let counted = 0;
    let last = 0;
    for (const { index, text, use } of frozenElapsed(file.source, memo)) {
      // They come in file order, so the lines are counted once, forwards.
      for (; counted < index; counted += 1) if (file.source[counted] === '\\n') line += 1;
      // A limit and the message beside it are one mistake.
      if (line === last) continue;
      last = line;
      const at = \`\${file.path}:\${line}\`;
      const said =
        use === 'limit'
          ? \`puts an upper limit on \${text}, which holds however long the work took\`
          : \`states \${text} in an error message, which is never the time the work took\`;
      findings.push({
        code: CODE,
        cause: \`\${at} \${said}: the test preload freezes Date.now() and this file never moves it, so the difference is 0 ms\`,
        fix: \`at \${at}, read both the start and the end from performance.now(), which the preload leaves running; for time the test decides, call advanceClock(ms) and expect the exact value — then: x verify --only boundaries\`,
        at,
      });
    }
  }
  return findings;
}

export const guard: Guard = {
  summary: 'a test limits no difference of two Date.now(), which its preload freezes',
  // Report-only where an app predates the rule; \`x new\` writes the "error" row.
  severity: 'warning',
  async check(_root, sources) {
    // The run's ONE read of the source: every guard asking for this glob shares the walk.
    const code = await sources.files('{apps,packages}/**/*.{ts,tsx}');
    return frozenClockLimits(
      code
        .filter((file) => /\\.test\\.tsx?$/.test(file.path))
        .map((file) => ({ path: file.path, source: file.text })),
      sources.memoBlank,
    );
  },
};
`;

/** The rule as a file of its own, `guards/frozen-clock-limit.ts`, and the test that proves it there. */
export const frozenClockLimitGuardFiles = (): readonly GeneratedFile[] => [
  { path: `guards/${NAME}.ts`, contents: source() },
  { path: `guards/${NAME}.test.ts`, contents: frozenClockLimitTest(CODE) },
];
