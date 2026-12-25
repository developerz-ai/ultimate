// The `frozen-clock-limit` guard: a test never limits a difference of two `Date.now()`. The preload
// freezes that clock, so the difference is 0 and the assertion passes whatever it was to guard. Its
// scanner is `guard-frozen-clock-limit-scan.ts`, carried as text.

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
// Why: \`@ultimat3/testing/preload\` freezes \`Date\` in every test. \`Date.now() - started\` is what the
// test itself advanced, 0 when it advanced nothing, so \`expect(Date.now() - started).toBeLessThan(2_000)\`
// passes with the promise it guards broken, and an error message that states it says 0 ms.
// Read: every \`*.test.ts\` and \`*.test.tsx\` under apps/ and packages/, for \`Date.now() - <name>\`
// where the name was last bound to \`Date.now()\`, a difference of two such names, or a name holding
// either, under \`toBeLessThan\`, \`not.toBeGreaterThan\`, \`<\`, an \`if (… >\`, or inside an error's
// text. Right, and never listed: an exact value after \`advanceClock\`, a date in the past.
// Left alone: a file that calls \`realClock()\` or \`restoreDeterminism()\`, and a callback handed to
// \`page.evaluate\`, which runs on the browser's clock. Not read: a limit written before the
// difference (\`5 > took\`), a start kept in a property, a difference a function returns.

import type { Finding, Guard } from '@ultimat3/cli';

/** The app owns the codes its own conventions raise — this one is named for the guard. */
const CODE = '${CODE}';

export interface TestFile {
  /** App-root-relative POSIX path, so the finding names the file an author opens. */
  readonly path: string;
  readonly source: string;
}

${SCAN}

/** Hands the wall clock back, for a scope or for good: a difference there is time that passed. */
const REAL_CLOCK = /(?<![\\w$])(?:realClock|restoreDeterminism)\\s*\\(/;

/** Pure — the caller does the I/O — so the rule is testable without a filesystem. */
export function frozenClockLimits(files: readonly TestFile[]): readonly Finding[] {
  const findings: Finding[] = [];
  for (const file of files) {
    const limits = frozenElapsed(file.source);
    if (limits.length === 0 || REAL_CLOCK.test(codeOf(file.source))) continue;
    let line = 1;
    let counted = 0;
    let last = 0;
    for (const { index, text, use } of limits) {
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
        cause: \`\${at} \${said}: the test preload freezes Date.now(), so the difference is only what the test itself advanced, 0 ms when it advanced nothing\`,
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
    );
  },
};
`;

/** `guards/frozen-clock-limit.ts` and its test. No index, no registry — the directory registers it. */
export const frozenClockLimitGuardFiles = (): readonly GeneratedFile[] => [
  { path: `guards/${NAME}.ts`, contents: source() },
  { path: `guards/${NAME}.test.ts`, contents: frozenClockLimitTest(CODE) },
];
