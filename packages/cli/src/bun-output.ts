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
