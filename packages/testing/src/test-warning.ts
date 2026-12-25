// The one channel a GREEN test speaks on: a line saying the test proves less than it reads as — a
// mock left by another file answered, a stand-in took what the real service refuses. Printed on
// stderr, marked, so a person sees it and `x verify` can lift it. No import: `quiet-logs.ts` loads
// this before `@ultimat3/core`.

/** What every such line starts with; `testWarningsIn` finds them by it. */
export const TEST_WARNING_MARK = 'x test warning: ';

export interface TestWarning {
  readonly cause: string;
  readonly fix: string;
}

export type WarnTest = (warning: TestWarning) => void;

/** A warner that says each thing once, on one line, whatever a cause quotes. */
export function testWarnings(write: (line: string) => void): WarnTest {
  const said = new Set<string>();
  return ({ cause, fix }) => {
    const line = `${cause} — fix: ${fix}`.replace(/\s*[\r\n]+\s*/g, ' ');
    if (said.has(line)) return;
    said.add(line);
    write(`${TEST_WARNING_MARK}${line}\n`);
  };
}

/** The process's own. A warning is a fact about the suite, so once per worker is enough. */
export const warnTest: WarnTest = testWarnings((line) => void process.stderr.write(line));

/** Every warning in a run's output, each once, without its mark: what a gate step carries. */
export const testWarningsIn = (output: string): readonly string[] => [
  ...new Set(
    output
      .split('\n')
      .filter((line) => line.startsWith(TEST_WARNING_MARK))
      .map((line) => line.slice(TEST_WARNING_MARK.length).trimEnd()),
  ),
];

/**
 * Events of the packages below this one that are about the TEST: a stand-in, an eval's gate, the
 * memory entity driver's own name for the first (`MEMORY_PARITY`, `@ultimat3/entity`), and a text
 * cut mid-emoji, which is stored today and refused from the next major.
 */
const ABOUT_THE_TEST = /^(?:(?:fake|eval)\.|entity\.(?:memory\.parity|text\.half_character)$)/;

/**
 * A log line of a package below this one, printed when it is about the test: a stand-in (the memory
 * disk, a local bus) saying what the service it stands for would have refused, an eval saying what
 * it did not run. Every other line stays where `quiet-logs.ts` sends it.
 */
export function forwardWarning(line: string, level: string, warn: WarnTest = warnTest): void {
  // A run drops thousands of lines; only a warning is worth a parse.
  if (level !== 'warn') return;
  let entry: unknown;
  try {
    entry = JSON.parse(line);
  } catch {
    return;
  }
  if (typeof entry !== 'object' || entry === null) return;
  const { msg, cause, fix } = entry as Record<string, unknown>;
  if (typeof msg !== 'string' || !ABOUT_THE_TEST.test(msg)) return;
  if (typeof cause === 'string' && typeof fix === 'string') warn({ cause, fix });
}
