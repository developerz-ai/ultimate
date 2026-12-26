// The `unzoned-date` guard `x new` ships: no date is formatted without an explicit IANA zone.
// `AGENTS.md` has always stated the rule and NOTHING enforced it — `toLocaleDateString('en-US')`
// in a scaffolded page was green on `x verify`, and it renders the SERVER's zone, so the same row
// reads as two different days depending on which container answered.

import { guardCode } from './guard';
import type { GeneratedFile } from './naming';

/**
 * Derived from the guard's name, never written as a literal — the same rule `x g guard` follows.
 * An `X_*` literal in framework source is a FRAMEWORK code: `error-catalog.test.ts` refuses one the
 * registry does not hold, and `wiki/Error-Codes.md` would owe it a row. The APP owns the codes its
 * own conventions raise, so this one is spelled by the file it lands in and nowhere else.
 */
const NAME = 'unzoned-date';
const CODE = guardCode(NAME);

const source =
  (): string => `// unzoned-date: a date is stored in UTC and formatted with an explicit IANA zone, never with the
// host's ambient one. \`x verify\` discovers every file in \`guards/\` and runs its \`guard\` inside
// the \`boundaries\` step — nothing registers this file, so nothing can forget to.

import type { Finding, Guard } from '@ultimat3/cli';

/** The app owns the codes its own conventions raise — this one is named for the guard. */
const CODE = '${CODE}';

/**
 * Every call whose output depends on a zone. The \`(\` is the start of the argument list.
 * \`.toDateString()\` / \`.toTimeString()\` take no options at all: always the host's zone.
 */
const FORMATTER =
  /(?:\\.toLocale(?:Date|Time)?String|\\.to(?:Date|Time)String|Intl\\.DateTimeFormat)\\s*\\(/g;

/**
 * A \`timeZone\` KEY — written \`timeZone: z\`, the shorthand \`{ timeZone }\`, or quoted
 * \`{ 'timeZone': z }\`, which is the same property. A substring test read \`timeZoneName\`, which
 * only labels the zone the host already chose, as a zone. A quoted key takes only \`:\` — a
 * quoted \`'timeZone',\` is a string in a list, not an option.
 */
const ZONED = /\\btimeZone\\s*[:,}]|(['"])timeZone\\1\\s*:/;

/** What follows a formatter's \`)\` when it only reports its options — the host zone among them. */
const RESOLVED = /^\\s*\\.\\s*resolvedOptions\\s*\\(/;

/**
 * The zoned call that replaces a formatter with no zone option. A \`Map\`, not an object: an
 * object literal's prototype answers \`toLocaleString\`, and the bare call would read as one.
 */
const ZONED_FORM: ReadonlyMap<string, string> = new Map([
  ['toDateString', 'toLocaleDateString'],
  ['toTimeString', 'toLocaleTimeString'],
]);

/** What a fix hands the call: names that exist once its import is there, so the line compiles. */
const ZONED_ARGS = "(currentLocale(), { timeZone: 'UTC' })";
const WITH_IMPORT =
  "with import { currentLocale } from '@ultimat3/i18n' (in an island: the locale its page passes it) — then: x verify --only boundaries";

const THEN = 'Then: x verify --only boundaries';

/** The options a call passes, on one line: what follows the first comma of its own, or \`''\`. */
const optionsOf = (args: string): string => {
  let depth = 0;
  let at = 0;
  for (const char of args) {
    at += char.length;
    if ('([{'.includes(char)) depth += 1;
    else if (')]}'.includes(char)) depth -= 1;
    else if (char === ',' && depth === 0) break;
  }
  return args.slice(at).trim().replace(/,$/, '').replaceAll(/\\s+/g, ' ');
};

/** The options with a zone among them, for a call whose options are no literal to add one to. */
const zonedOptions = (options: string): string => {
  if (options === 'undefined') return "{ timeZone: 'UTC' }";
  return \`{ ...\${/^[\\w$.]+$/.test(options) ? options : \`(\${options})\`}, timeZone: 'UTC' }\`;
};

/**
 * The zone, added to what the call already passes: a call written over it would lose a locale the
 * reader chose, or a 24-hour clock. \`undefined\` for a call that passes nothing.
 */
const zoneFor = (args: string, called: string, path: string): string | undefined => {
  if (args.trim() === '') return undefined;
  const options = optionsOf(args);
  const passed = \`\${called} is passed in \${path}\`;
  const code =
    options === ''
      ? \`{ timeZone: 'UTC' }   // after the locale \${passed}\`
      : options.startsWith('{')
        ? \`timeZone: 'UTC',   // into the options \${passed}\`
        : \`\${zonedOptions(options)}   // in place of the options \${passed}\`;
  const number =
    called === 'toLocaleString'
      ? '. A NUMBER has no zone: new Intl.NumberFormat(…).format(n), with the arguments it has'
      : '';
  return \`\${code}, or the IANA zone it is meant in\${number}. \${THEN}\`;
};

export interface SourceFile {
  /** App-root-relative POSIX path, so the finding names the file an author opens. */
  readonly path: string;
  readonly source: string;
}

/**
 * Comments blanked IN PLACE — not deleted — so the line number a finding reports still points at
 * the source line. What it does not blank is a string body: a call spelled inside a quoted string
 * is reported, which is the one false positive this rule can produce and the reason its own test
 * lives in \`guards/\`, which nothing here scans.
 */
const blank = (text: string): string =>
  text
    .replaceAll(/\\/\\*[\\s\\S]*?\\*\\//g, (match) => match.replaceAll(/[^\\n]/g, ' '))
    .replaceAll(/(?<![:\\w])\\/\\/[^\\n]*/g, (match) => ' '.repeat(match.length));

/**
 * The call's own argument list, from its \`(\` to the \`)\` that closes it. Depth-counted rather
 * than "up to the next \`)\`": \`toLocaleDateString(locale, { timeZone: zoneFor(x) })\` closes twice
 * before the one that ends the call, and reading only the first would report a zoned call.
 */
function argumentsOf(text: string, open: number): string {
  let depth = 0;
  for (let index = open; index < text.length; index += 1) {
    const char = text[index];
    if (char === '(') depth += 1;
    else if (char === ')') {
      depth -= 1;
      if (depth === 0) return text.slice(open + 1, index);
    }
  }
  return text.slice(open + 1);
}

const lineOf = (text: string, index: number): number => text.slice(0, index).split('\\n').length;

/** Pure — the caller does the I/O — so the rule is testable without a filesystem. */
export function unzonedDates(files: readonly SourceFile[]): readonly Finding[] {
  const findings: Finding[] = [];
  for (const file of files) {
    const text = blank(file.source);
    for (const match of text.matchAll(FORMATTER)) {
      const open = match.index + match[0].length - 1;
      const args = argumentsOf(text, open);
      if (ZONED.test(args)) continue;
      // \`Intl.DateTimeFormat().resolvedOptions()\` READS the host's zone and formats nothing: it is
      // how a browser learns which zone to pass. Only a formatter that goes on to format is a date.
      if (RESOLVED.test(text.slice(open + args.length + 2))) continue;
      const line = lineOf(text, match.index);
      // The bare \`.toLocaleString(\` is ALSO \`Number.prototype.toLocaleString\`, and a regex cannot
      // tell a count from a date. The match stands — a date formatted this way is the defect this
      // guard exists for — but the fix names the number exit too, because \`{ timeZone }\` is not
      // one: a number ignores it, and an author following the fix verbatim would ship a lie.
      const bare = match[0].trim() === '.toLocaleString(';
      const called = match[0].replaceAll(/^\\.|\\s*\\($/g, '');
      const zoned = ZONED_FORM.get(called);
      findings.push({
        code: CODE,
        cause: \`\${file.path}:\${line} calls \${match[0].trim()}) with no timeZone — it formats in whatever zone the process happens to run in, so one row reads as two different days across two containers\`,
        fix:
          zoneFor(args, called, file.path) ??
          (zoned !== undefined
            ? \`\${called}() has no zone option — in \${file.path} call \${zoned}\${ZONED_ARGS} instead, \${WITH_IMPORT}\`
            : bare
              ? \`in \${file.path}: a Date → pass an explicit IANA zone, toLocaleString\${ZONED_ARGS}; a NUMBER → new Intl.NumberFormat(currentLocale()).format(…) around it instead, \${WITH_IMPORT}\`
              : \`pass an explicit IANA zone in \${file.path}: \${called}\${ZONED_ARGS}, \${WITH_IMPORT}\`),
        at: \`\${file.path}:\${line}\`,
      });
    }
  }
  return findings;
}

export const guard: Guard = {
  summary: 'a date is never formatted without an explicit IANA time zone',
  async check(_root, sources) {
    // A test's subject is often the wrong shape on purpose; excluding it hides no rendered date
    // from a user. The run's ONE read of the source: every guard asking for this glob shares it.
    const code = await sources.files('{apps,packages}/**/*.{ts,tsx}');
    return unzonedDates(
      code
        .filter((file) => !/\\.(?:test|d)\\.tsx?$/.test(file.path))
        .map((file) => ({ path: file.path, source: file.text })),
    );
  },
};
`;

const test =
  (): string => `// The rule, driven directly. Failure case first: a guard whose rule silently stopped matching is
// a green gate over the convention it was written to enforce.

import { expect, unitTest } from '@ultimat3/testing';
import { unzonedDates } from './unzoned-date';

const file = (source: string) => [{ path: 'apps/web/app/dashboard/page.tsx', source }];

unitTest('toLocaleDateString with no timeZone is refused', () => {
  const findings = unzonedDates(file("const shown = at.toLocaleDateString('en-US');"));
  expect(findings).toHaveLength(1);
  expect(findings[0]?.code).toBe('${CODE}');
  expect(findings[0]?.fix).toContain('timeZone');
});

unitTest('an explicit zone satisfies it, even nested behind another call', () => {
  const zoned = "at.toLocaleDateString('en-US', { timeZone: zoneFor(actor) });";
  expect(unzonedDates(file(zoned))).toEqual([]);
});

unitTest('Intl.DateTimeFormat and toLocaleTimeString are the same rule', () => {
  expect(unzonedDates(file("new Intl.DateTimeFormat('en-US').format(at);"))).toHaveLength(1);
  expect(unzonedDates(file("at.toLocaleTimeString('en-US');"))).toHaveLength(1);
});

unitTest('the bare toLocaleString names the number exit, since a count matches it too', () => {
  const findings = unzonedDates(file("const shown = count.toLocaleString('en-US');"));
  expect(findings).toHaveLength(1);
  expect(findings[0]?.fix).toContain('Intl.NumberFormat');
  expect(findings[0]?.fix).toContain('timeZone');
  // The dated forms are unambiguous and keep the zone-only fix.
  const dated = unzonedDates(file("at.toLocaleDateString('en-US');"));
  expect(dated[0]?.fix).not.toContain('Intl.NumberFormat');
});

unitTest('timeZoneName labels the zone, it does not choose one', () => {
  const named = "at.toLocaleString('en-US', { timeZoneName: 'short' });";
  expect(unzonedDates(file(named))).toHaveLength(1);
  const shorthand =
    "new Intl.DateTimeFormat('en-US', { timeZoneName: 'short', timeZone }).format(at);";
  expect(unzonedDates(file(shorthand))).toEqual([]);
});

unitTest('a quoted key is the same key, and a quoted timeZoneName is still only a label', () => {
  expect(unzonedDates(file("at.toLocaleString('en-US', { 'timeZone': 'UTC' });"))).toEqual([]);
  expect(unzonedDates(file('at.toLocaleString("en-US", { "timeZone": zone });'))).toEqual([]);
  const label = "at.toLocaleString('en-US', { 'timeZoneName': 'short' });";
  expect(unzonedDates(file(label))).toHaveLength(1);
});

unitTest('toDateString and toTimeString name the zoned call', () => {
  const date = unzonedDates(file('const shown = at.toDateString();'));
  expect(date).toHaveLength(1);
  expect(date[0]?.fix).toContain('toLocaleDateString(currentLocale(), {');
  const time = unzonedDates(file('const shown = at.toTimeString();'));
  expect(time).toHaveLength(1);
  expect(time[0]?.fix).toContain('toLocaleTimeString(currentLocale(), {');
});

unitTest('reading the host zone through resolvedOptions() formats no date', () => {
  const read = 'const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;';
  expect(unzonedDates(file(read))).toEqual([]);
  expect(unzonedDates(file("Intl.DateTimeFormat('en').formatToParts(at);"))).toHaveLength(1);
});

unitTest('a commented-out call is a note, not a call', () => {
  expect(unzonedDates(file("// at.toLocaleDateString('en-US');"))).toEqual([]);
});
`;

/** `guards/unzoned-date.ts` and its test. No index, no registry — the directory registers it. */
export const unzonedDateGuardFiles = (): readonly GeneratedFile[] => [
  { path: 'guards/unzoned-date.ts', contents: source() },
  { path: 'guards/unzoned-date.test.ts', contents: test() },
];
