// The shapes one `bun test` run is printed in, read as one: bare, grouped on GitHub Actions
// (`::group::a.test.ts:`), coloured under `FORCE_COLOR` (`✓` for `(pass)`, an escape before every
// count). A leaf: every reader of bun's output asks here, never a second regex.

const ESC = String.fromCharCode(27);
const CODE = `${ESC}\\[[\\d;]*m`;
/**
 * A coloured test line, to the byte: a reset, one colour, the mark, an escape; then more of them and
 * the name, or in a `describe` a space, a reset and `group > name`. A crashed worker's
 * `✗ a.test.ts (worker crashed…)` has bold after that space: it is no test, and keeps its mark as in
 * a bare run. So does a red mark the program under test printed: bun opens that line with a reset
 * and a colour too, and the program's own colour comes after them.
 */
const RESET = `${ESC}\\[0m`;
const MARKED = new RegExp(`^${RESET}${CODE}([✓✗»✎])${CODE}(?=(?:${CODE})+ | ${RESET})`, 'gm');
/**
 * The colours bun writes and no other escape. `Bun.stripANSI` reads on from one a test left
 * unfinished, a colour cut by `slice()`, to whatever ends it lines later, bun's own among them.
 */
const COLOUR = new RegExp(CODE, 'g');
const WORDS: ReadonlyMap<string, string> = new Map([
  ['✓', '(pass)'],
  ['✗', '(fail)'],
  ['»', '(skip)'],
  ['✎', '(todo)'],
]);

/** `output` as bun prints it to a file with no colour asked for: what the readers are written over. */
export const plainBunOutput = (output: string): string =>
  output.includes(ESC)
    ? output.replace(MARKED, (_line, mark: string) => WORDS.get(mark) ?? mark).replace(COLOUR, '')
    : output;

/** `4 tests failed:`, then those four lines again: bun ends a run of more than 20 tests so. */
const RECAP = /^(\d+) tests? (skipped|todo|failed):$/;
const AGAIN: ReadonlyMap<string, string> = new Map([
  ['skipped', '(skip) '],
  ['todo', '(todo) '],
  ['failed', '(fail) '],
]);

/**
 * `plainBunOutput`, each test said once: for a reader that counts tests or asks whose they are. Read
 * as more of the run, bun's closing list doubled every failure and put it under the last file, which
 * had passed. A list is its heading and exactly as many lines of its kind; less is a test's own text.
 */
export function bunOutputOnce(output: string): string {
  const lines = plainBunOutput(output).split('\n');
  const kept: string[] = [];
  for (let at = 0; at < lines.length; at += 1) {
    const line = lines[at] ?? '';
    const [, count = '0', kind = ''] = RECAP.exec(line) ?? [];
    const again = lines.slice(at + 1, at + 1 + Number(count));
    const mark = AGAIN.get(kind);
    if (
      mark !== undefined &&
      again.length === Number(count) &&
      again.every((one) => one.startsWith(mark))
    )
      at += again.length;
    else kept.push(line);
  }
  return kept.join('\n');
}

/** Bun prints `<path>:` before it loads a file, `(run #2)` after it under `--rerun-each`. */
const HEADER = /^(?:::group::)?(\S.*):(?: \(run #\d+\))?$/;
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;

/** The path a header line names: any line ending in `:` reads as one, so check it against the run. */
export const headerPath = (line: string): string | undefined => {
  const path = HEADER.exec(line.trimEnd())?.[1];
  return path?.startsWith('::') === true ? undefined : path;
};

/** `headerPath` where there is no list of files to check it against: a test file's name only. */
export const testFileHeader = (line: string): string | undefined => {
  const path = headerPath(line);
  return path !== undefined && TEST_FILE.test(path) ? path : undefined;
};

/** What closes a `::group::` header's file. */
export const isGroupEnd = (line: string): boolean => line.trimEnd() === '::endgroup::';
