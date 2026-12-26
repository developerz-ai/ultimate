// The enforcement half of `scripts/input-growth.ts`: this file IS the build error. Every reader of
// a stranger's text in the real tree is timed here, one test each, and the two versions that
// shipped quadratic are timed beside them, so the check that let nothing through still can.
// slow: each reader is timed at the largest input it accepts, over every shape; that time is the assertion.

import { describe, expect, setDefaultTimeout, test } from 'bun:test';
// The gate passes ULTIMATE_TEST_PACE to every child run; a fixed backstop would ignore it and turn
// an honest slow-machine scan into a timeout. paced() stretches the same declared number there.
import { paced } from '../packages/core/src/test-pace';
import { INPUT_ROWS, inputGrowthResult, sweepRow, tableFindings } from './input-growth';
import { type CorpusFile, corpus, corpusFile } from './lib/corpus';
import { readersIn } from './lib/input-growth-listed';
import { OWN_TEXT } from './lib/input-growth-own-text';
import type { InputRow } from './lib/input-growth-row';
import { REPO_SCAN_TIMEOUT_MS as BASE_REPO_SCAN_TIMEOUT_MS, repoRoot } from './lib/run';

// A backstop, not an assertion: each row is a fraction of a second.
const REPO_SCAN_TIMEOUT_MS = paced(BASE_REPO_SCAN_TIMEOUT_MS);
setDefaultTimeout(REPO_SCAN_TIMEOUT_MS);

const SLOW = 'X_INPUT_GROWTH_SUPERLINEAR';
const UNLISTED = 'X_INPUT_GROWTH_UNLISTED';
const STALE = 'X_INPUT_GROWTH_STALE';

// Timing a quadratic reader is the point of these cases, not a scan that should need a backstop:
// the Markdown sweep alone measures 139 s of CPU over its 173 shapes (171 s wall on 2026-12-26),
// so the 180 s repo-scan budget left no room for the parallel gate's contention. This is a backstop
// for that benchmark, not a threshold any assertion reads.
const BENCHMARK_TIMEOUT_MS = paced(600_000);

const codes = (findings: readonly { readonly code: string }[]) => findings.map(({ code }) => code);

describe('every reader in this tree is linear', () => {
  test.each(INPUT_ROWS.map((row) => [row.name, row] as const))('%s', async (_name, row) => {
    const swept = await sweepRow(row, await corpus(repoRoot(), 'shipped'));
    expect(swept.findings).toEqual([]);
    expect(swept.shapes).toBeGreaterThan(40);
  });
});

describe('what shipped quadratic is caught', () => {
  const PATH = 'packages/a/src/reader.ts';
  const caught = async (source: string, run: InputRow['run'], starts: readonly string[] = []) => {
    const row = { name: 'a reader', reads: [`${PATH}#read`], limit: 262_144, run, starts };
    return (await sweepRow(row, [corpusFile(PATH, source)])).findings;
  };

  // packages/ui/src/content/markdown-parse.ts until 33.1.3, and what replaced it.
  const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;

  test(
    'the Markdown heading, on no hint of where to look',
    async () => {
      const source = `const ATX = ${String(HEADING)};`;
      const [finding] = await caught(source, (text) =>
        text.split('\n').map((l) => HEADING.exec(l)),
      );
      expect(finding?.code).toBe(SLOW);
      expect(finding?.at).toBe(`${PATH}:1`);
      expect(finding?.cause).toContain('at the 262144 it is handed at most');
    },
    BENCHMARK_TIMEOUT_MS,
  );

  test('the SVG tag scan, named by the line its regex is on', async () => {
    // packages/storage/src/upload.ts until 33.1.3: from every `<?` to the end of the upload.
    const markup = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<([^\s<>/]+)/g;
    const source = `\n\nconst MARKUP = ${String(markup)};`;
    const [finding] = await caught(source, (text) => [...text.matchAll(markup)].length, ['<a>']);
    expect([finding?.code, finding?.at]).toEqual([SLOW, `${PATH}:3`]);
  });

  test('a loop, which no regex rule would see', async () => {
    const read = (text: string): string[] => {
      const names: string[] = [];
      for (const name of text.split(',')) if (!names.includes(name)) names.push(name);
      return names;
    };
    const [finding] = await caught("text.split(',')", read);
    expect([finding?.code, finding?.at]).toEqual([SLOW, PATH]);
  });

  test('and the same heading read in one pass is not', async () => {
    const read = (text: string): string => text.trimEnd().replace(/^#{1,6}/, '');
    expect(await caught(`const ATX = ${String(HEADING)};`, read)).toEqual([]);
  });

  test('a shape a row excuses is timed on its own, and refused once it is linear', async () => {
    const read = (text: string): boolean => /[^a]b*$/.test(text.replaceAll('~', ''));
    const known = { skip: /~/, still: (n: number) => '~'.repeat(n), why: '~ is slow' };
    const row = { name: 'a reader', reads: [`${PATH}#read`], limit: 65_536, run: read, known };
    const { findings } = await sweepRow(row, [corpusFile(PATH, "'~'")]);
    expect(findings.map(({ code, cause }) => [code, cause.includes('~ is slow')])).toEqual([
      [STALE, true],
    ]);
    const quadratic = (text: string): number => {
      let steps = 0;
      for (let at = text.length; at > 0; at -= 1) steps += text.replaceAll('~', '-').length;
      return steps;
    };
    const slow = {
      ...row,
      limit: 2048,
      run: (text: string) => text.includes('~') && quadratic(text),
    };
    expect((await sweepRow(slow, [corpusFile(PATH, "'~'")])).findings).toEqual([]);
  });
});

describe('no reader is left out', () => {
  const file = (source: string, path = 'packages/http/src/new.ts'): CorpusFile =>
    corpusFile(path, source);
  const found = (source: string, path?: string) =>
    readersIn([file(source, path)]).map(({ id }) => id);

  test('this tree: every one found is in a row or says whose text it reads', async () => {
    const files = await corpus(repoRoot(), 'shipped');
    expect(tableFindings(files)).toEqual([]);
    // Non-vacuous: a rule that matched nothing would say the same.
    expect(readersIn(files).length).toBeGreaterThan(100);
    expect(Object.keys(OWN_TEXT).length).toBeLessThan(12);
  });

  test('a new one is refused, with the row to add', () => {
    const files = [file('\nexport function parseRange(header: string | null): Range {}')];
    const [finding, ...others] = tableFindings(files, [], {});
    expect(others).toEqual([]);
    expect([finding?.code, finding?.at]).toEqual([UNLISTED, 'packages/http/src/new.ts:2']);
    expect(finding?.fix).toContain("reads: ['packages/http/src/new.ts#parseRange']");
  });

  test('until a row reads it, or the table of our own text says whose it is', () => {
    const files = [file('export function parseRange(header: string): Range {}')];
    const id = 'packages/http/src/new.ts#parseRange';
    const row: InputRow = { name: 'Range', reads: [id], limit: 1, run: () => undefined };
    expect(tableFindings(files, [row], {})).toEqual([]);
    expect(tableFindings(files, [], { [id]: 'the operator' })).toEqual([]);
    const other = { ...row, reads: ['packages/http/src/new.ts#parseOther'] };
    expect(codes(tableFindings(files, [other], {}))).toEqual([UNLISTED, STALE]);
  });

  test.each([
    ['a function', 'export function parseX(text: string): X {}'],
    ['a const', 'export const decodeX = (raw: string | null | undefined): X => x;'],
    [
      'async, generic, over two lines',
      'export async function sniffX<T>(\n  bytes: Uint8Array,\n) {}',
    ],
    ['a second verb', 'export function negotiateX(header: string | null, order: string[]) {}'],
    ['a `try` in front', 'export function tryNormalizeX(text: string): X | undefined {}'],
    ['its text second', 'export function decodeX(provider: Id, idToken: string): X {}'],
    [
      'its text last, behind a callback, a generic and a default',
      'export const parseX = async <T>(\n  read: (a: A, b: B) => Map<string, C>,\n  { o }: O = {},\n  raw: string | null,\n) => x;',
    ],
    [
      'its text behind a name the program chose',
      'export function parseX(path: string, text: string) {}',
    ],
  ])('named for reading: %s', (_name, source) => {
    expect(found(source)).toHaveLength(1);
  });

  test('reading a request beside a regex with an unbounded repeat', () => {
    const regex = 'const Q = /q=\\s*(.*)/;';
    expect(found(`${regex}\nrequest.headers.get('accept');`)).toEqual(['packages/http/src/new.ts']);
    expect(found(`${regex}\nurl.searchParams.get('q');`)).toHaveLength(1);
    expect(found(regex)).toEqual([]);
    expect(found("const Q = /^[+*]?q=[a-z]{1,4}\\*$/;\nrequest.headers.get('accept');")).toEqual(
      [],
    );
    expect(found("// headers.get('a')\nconst Q = /a+/;")).toEqual([]);
  });

  test.each([
    ['a name the program chose', 'export function parseX(path: string) {}'],
    ['something already parsed', 'export function parseX(raw: unknown) {}'],
    [
      'a text inside another parameter',
      'export function parseX(o: { text: string }, f: (text: string) => X) {}',
    ],
    ['a text after the parameters', 'export function parseX(o: O): (a: A, text: string) => X {}'],
    ['a parameter list that never closes', 'export function parseX(o: O, '],
    ['not exported', 'function parseX(text: string) {}'],
    ['source a template emits', 'const a = `\nexport function parseX(text: string) {}\n`;'],
  ])('and not %s', (_name, source) => {
    expect(found(source)).toEqual([]);
  });

  test("nor a package that reads the author's own files, nor a test", () => {
    const source = 'export function parseX(text: string) {}';
    expect(found(source, 'packages/testing/src/a.ts')).toEqual([]);
    expect(found(source, 'packages/http/src/a.test.ts')).toEqual([]);
    expect(found(source, 'packages/http/src/a-fixture.ts')).toEqual([]);
    expect(found(source, 'packages/http/src/a.ts')).toHaveLength(1);
  });

  test("the CLI reads the author's source, and a request only where it serves one", () => {
    const parses = 'export function parseX(text: string) {}';
    const serves = "const Q = /q=(.*)/;\nrequest.headers.get('accept');";
    expect(found(`${parses}\n${serves}`, 'packages/cli/src/a.ts')).toEqual([
      'packages/cli/src/a.ts',
    ]);
    expect(found(parses, 'packages/cli/src/a.ts')).toEqual([]);
    expect(found(serves, 'packages/cli/src/templates/a.ts')).toEqual([]);
  });

  test('a row whose reader is gone holds nothing, and says so', () => {
    const files = [file('export function other(text: string) {}')];
    const row = { name: 'Range', limit: 1, run: () => undefined };
    const moved = { ...row, reads: ['packages/http/src/new.ts#parseRange'] };
    const deleted = { ...row, reads: ['packages/http/src/old.ts#parseRange'] };
    expect(codes(tableFindings(files, [moved], {}))).toEqual([STALE]);
    expect(codes(tableFindings(files, [deleted], {}))).toEqual([STALE]);
    expect(codes(tableFindings(files, [], { 'packages/http/src/old.ts': 'ours' }))).toEqual([
      STALE,
    ]);
  });
});

test('words in no row are refused, never a clean run over nothing', async () => {
  const result = await inputGrowthResult(repoRoot(), 'no such reader');
  expect([result.ok, codes(result.findings ?? [])]).toEqual([false, ['X_CLI_BAD_FLAG']]);
});
