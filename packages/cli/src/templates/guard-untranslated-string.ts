// The `untranslated-string` guard `x new` ships: no user-facing string is typed into a page.
// `AGENTS.md` has always stated the rule and NOTHING enforced it — a hardcoded JSX string sitting
// beside a `t()` call in a scaffolded page was green on `x verify`, and `x i18n check` cannot see
// it either: a literal that is in no catalog is a literal the catalog audit has no key for.

// why: a template is built synchronously, and Bun reads a file only asynchronously.
import { readFileSync } from 'node:fs';
import { guardCode } from './guard';
import type { GeneratedFile } from './naming';

/** The reader of what a page types, carried as its own text: a guard imports nothing but types. */
const TYPED_STRINGS = readFileSync(
  new URL('./guard-untranslated-string-scan.ts', import.meta.url),
  'utf8',
);

/**
 * Derived from the guard's name, never written as a literal — the same rule `x g guard` follows.
 * An `X_*` literal in framework source is a FRAMEWORK code: `error-catalog.test.ts` refuses one the
 * registry does not hold, and `wiki/Error-Codes.md` would owe it a row. The APP owns the codes its
 * own conventions raise, so this one is spelled by the file it lands in and nowhere else.
 */
const NAME = 'untranslated-string';
const CODE = guardCode(NAME);

const source =
  (): string => `// untranslated-string: every user-facing string on a rendered surface goes through \`t()\` —
// a text node, and an attribute a user reads or hears (\`aria-label\`, \`title\`, \`alt\`, …).
// \`x verify\` discovers every file in \`guards/\` and runs its \`guard\` inside the \`boundaries\`
// step — nothing registers this file, so nothing can forget to.
//
// REPORTED, not refused: a string inside \`{…}\` (\`{open ? 'Close' : 'Open'}\`), and text beside a
// child element or in a tag whose attributes hold a \`>\`. Only what reads as words: never a class
// name, a key, an id, a unit or a code sample.

import type { Finding, Guard, GuardSources } from '@ultimat3/cli';

/** The app owns the codes its own conventions raise — this one is named for the guard. */
const CODE = '${CODE}';

${TYPED_STRINGS}
/** A finding this guard only reports: \`severity\` keeps it off the gate's red. */
type Reported = Finding & { readonly severity?: 'warning' };

/**
 * \`<tag …>text</tag>\`, matched on the CLOSING tag rather than on the next \`<\`.
 *
 * That is the whole reason this rule can run over TypeScript at all: \`createSignal<State>('idle')\`
 * is a \`>\` followed by prose-shaped source, and a pattern reading to the next \`<\` reports every
 * generic in the file. A closing tag that names the same element cannot be a type argument.
 *
 * Only the INNERMOST element matches — the content class excludes \`<\` and \`>\` — which is what the
 * rule wants: a parent whose children are elements has no text of its own.
 */
const ELEMENT = /<([A-Za-z][\\w.:-]*)(?:\\s[^<>]*)?>([^<>]*?)<\\/\\1>/g;
/** Two word characters in a row. One is \`&\`, \`×\`, an initial — never a sentence. */
const PROSE = /[\\p{L}\\p{N}]{2,}/u;
/** Elements whose text is a sample of code or input, which no locale translates. */
const CODE_ELEMENT = /^(?:code|pre|kbd|samp)$/;
/** \`&nbsp;\`, \`&#8212;\`, \`&#x2014;\`: a character reference, never a typed word. */
const ENTITY = /&(?:#(\\d+)|#x([\\da-f]+)|([a-z]\\w*));/gi;
/**
 * The named references an author types, by code point (the emitted guard stays ASCII); any other
 * is kept as written in what the finding shows.
 */
const NAMED_ENTITIES: Readonly<Record<string, number>> = {
  amp: 0x26,
  lt: 0x3c,
  gt: 0x3e,
  quot: 0x22,
  apos: 0x27,
  nbsp: 0xa0,
  ndash: 0x2013,
  mdash: 0x2014,
  hellip: 0x2026,
  lsquo: 0x2018,
  rsquo: 0x2019,
  ldquo: 0x201c,
  rdquo: 0x201d,
  laquo: 0xab,
  raquo: 0xbb,
  middot: 0xb7,
  bull: 0x2022,
  times: 0xd7,
  copy: 0xa9,
  reg: 0xae,
  trade: 0x2122,
};

/**
 * Character references decoded — the text a reader sees and a catalog entry holds, so
 * \`Save &amp; close\` is "Save & close". An unknown name is kept (\`shown\`) or dropped (to judge
 * prose by, since a reference is never a typed word).
 */
const decode = (text: string, unknown: 'shown' | 'dropped'): string =>
  text.replaceAll(ENTITY, (whole, decimal?: string, hex?: string, name?: string) => {
    const key = (name ?? '').toLowerCase();
    const point =
      decimal !== undefined
        ? Number(decimal)
        : hex !== undefined
          ? Number.parseInt(hex, 16)
          : // \`&constructor;\` names no entity: never Object.prototype's.
            Object.hasOwn(NAMED_ENTITIES, key)
            ? NAMED_ENTITIES[key]
            : undefined;
    if (point !== undefined) return point <= 0x10ffff ? String.fromCodePoint(point) : '';
    return unknown === 'shown' ? whole : ' ';
  });
/**
 * An attribute a user reads or hears, holding a typed string: \`aria-label="…"\`, \`{'…'}\`. Biome
 * writes JSX attributes with no space around \`=\`, so \`const title = '…'\` is never one, and the
 * look-behind keeps \`data-title\` out. \`{t('…')}\` and \`{props.label}\` are expressions, not text.
 */
const ATTRIBUTE =
  /(?<=\\s)(aria-label|aria-description|aria-placeholder|aria-roledescription|aria-valuetext|title|placeholder|alt|label)=(?:"([^"]*)"|'([^']*)'|\\{\\s*(?:"([^"]*)"|'([^']*)')\\s*\\})/g;

export interface SourceFile {
  /** App-root-relative POSIX path, so the finding names the file an author opens. */
  readonly path: string;
  readonly source: string;
}

/** Comments blanked IN PLACE — not deleted — so a reported line number still points at the source. */
const blank = (text: string): string =>
  text
    .replaceAll(/\\/\\*[\\s\\S]*?\\*\\//g, (match) => match.replaceAll(/[^\\n]/g, ' '))
    .replaceAll(/(?<![:\\w])\\/\\/[^\\n]*/g, (match) => ' '.repeat(match.length));

const lineOf = (text: string, index: number): number => text.slice(0, index).split('\\n').length;

/**
 * Every \`{…}\` child removed — \`{t('key')}\`, \`{props.row.title}\` — leaving only what was TYPED
 * between the tags.
 *
 * A depth scan and never a regex, because a JSX expression NESTS and a regex does not:
 * \`/\\{[^{}]*\\}/g\` strips the INNER group of
 * \`{t('app.feed.heading', { org: actor.org.name })}\` first, leaves the unbalanced remnant
 * \`{t('app.feed.heading',  )}\`, and then reads that remnant as prose — so every \`t()\` call with an
 * interpolation object or a template-literal key was reported as an untranslated string, which is
 * the exact opposite of the rule. Measured at 12 findings, all false, before this scan replaced it.
 *
 * A closing brace with nothing open is kept: it is a stray character, and prose it is not.
 */
const withoutExpressions = (children: string): string => {
  let out = '';
  let depth = 0;
  for (const character of children) {
    if (character === '{') {
      depth += 1;
      continue;
    }
    if (character === '}' && depth > 0) {
      depth -= 1;
      continue;
    }
    if (depth === 0) out += character;
  }
  return out;
};

/** Where the default locale's strings are written: the one file, or a split locale's directory. */
const FLAT_CATALOG = 'packages/i18n/catalogs/en.json';
const SPLIT_CATALOG =
  "its namespace's file in packages/i18n/catalogs/en/ (app.billing.title goes in en/app.json)";

/**
 * Pure — the caller does the I/O — so the rule is testable without a filesystem. \`catalog\` is
 * where the fix sends the new key: the flat file, unless the app splits its catalogs.
 */
export function untranslatedStrings(
  files: readonly SourceFile[],
  catalog = FLAT_CATALOG,
  memo?: GuardSources['memoBlank'],
): readonly Reported[] {
  const findings: Reported[] = [];
  for (const file of files) {
    const text = memo?.(blank, file.source, 'x:two-pass-comments:v1') ?? blank(file.source);
    /** Where a refused string stands: its element, or an attribute's opening quote. */
    const refused = new Set<number>();
    for (const match of text.matchAll(ELEMENT)) {
      // A code sample is input, never prose a locale restates; an entity is punctuation.
      if (CODE_ELEMENT.test(match[1] ?? '')) continue;
      const written = withoutExpressions(match[2] ?? '');
      // Decoded before judging: \`&amp; &lt;&gt;\` is punctuation, never words.
      if (!PROSE.test(decode(written, 'dropped'))) continue;
      refused.add(match.index);
      const typed = decode(written, 'shown').trim();
      findings.push({
        code: CODE,
        cause: \`\${file.path}:\${lineOf(text, match.index)} renders the typed string "\${typed}" inside <\${match[1] ?? 'element'}> — it is in no catalog, so every locale but the one it was typed in reads it verbatim\`,
        fix: \`add a key for "\${typed}" to \${catalog}, render it as {t('…')} in \${file.path}, then: x verify --only boundaries\`,
        at: \`\${file.path}:\${lineOf(text, match.index)}\`,
      });
    }
    for (const match of text.matchAll(ATTRIBUTE)) {
      const name = match[1] ?? 'title';
      const typed = (match[2] ?? match[3] ?? match[4] ?? match[5] ?? '').trim();
      if (!PROSE.test(typed)) continue;
      refused.add(match.index + match[0].search(/["']/));
      findings.push({
        code: CODE,
        cause: \`\${file.path}:\${lineOf(text, match.index)} renders the typed string "\${typed}" as its \${name} — it is in no catalog, so every locale but the one it was typed in reads it verbatim\`,
        fix: \`add a key for "\${typed}" to \${catalog}, write it as \${name}={t('…')} in \${file.path}, then: x verify --only boundaries\`,
        at: \`\${file.path}:\${lineOf(text, match.index)}\`,
      });
    }
    for (const string of typedStrings(file.source)) {
      const { attribute, element, expression, index, name } = string;
      if (refused.has(attribute ? index : element) && (attribute || !expression)) continue;
      const read = (unknown: 'shown' | 'dropped'): string =>
        expression ? string.text : decode(string.text, unknown);
      if (!isCopy(read('dropped'), string)) continue;
      const typed = read('shown').trim().replaceAll(/\\s+/g, ' ');
      const at = \`\${file.path}:\${lineOf(file.source, index)}\`;
      const finding = {
        code: CODE,
        cause: \`\${at} renders the typed string "\${typed}" \${attribute ? \`as its \${name}\` : \`inside <\${name}>\`} — it is in no catalog, so every locale but the one it was typed in reads it verbatim\`,
        fix: \`add a key for "\${typed}" to \${catalog}, put \${expression ? "t('…')" : "{t('…')}"} in its place in \${file.path}, then: x verify --only boundaries\`,
        at,
      };
      findings.push({ ...finding, severity: 'warning' });
    }
  }
  return findings;
}

export const guard: Guard = {
  summary: 'a rendered string comes from t(), never typed into the page',
  async check(root, sources) {
    const files: SourceFile[] = [];
    // Every rendered surface: an app's \`site/\` and \`app/\`, and the shared components under
    // \`packages/*/src\` — \`x new\` scaffolds a \`packages/ui\` whose components render to a user, so
    // a hardcoded string there used to be green. \`shared/\` holds the components both surfaces
    // import, so it renders too; \`api/\` renders nothing; \`packages/*/dist\` is a build output.
    //
    // TWO globs, and the rule is that a brace ALTERNATIVE may not contain a \`/\`. Measured on Bun
    // 1.4.0 against \`examples/dummy\`: \`{apps/*/{site,app},packages/*/src}/**/*.tsx\` and
    // \`{apps/web,packages/ui}/**/*.tsx\` each match ZERO files, where \`apps/*/{site,app}/**/*.tsx\`
    // matches 17 — so folding these into one line silently turns the guard off, which is worse than
    // the hole it closes. A LEADING group is fine and the stylesheet guards here rely on it:
    // \`{apps,packages}/**/*.scss\` matches all 15. \`shared/\` is read too: a component there renders
    // on every page that imports it, and leaving it out was a directory the rule never saw.
    for (const pattern of ['apps/*/{site,app,shared}/**/*.tsx', 'packages/*/src/**/*.tsx']) {
      // The run's ONE read: every guard asking for these two globs shares the walk.
      for (const file of await sources.files(pattern)) {
        if (/\\.test\\.tsx?$/.test(file.path)) continue;
        files.push({ path: file.path, source: file.text });
      }
    }
    // A split app's \`en/\` holds the barrel \`x i18n split\` writes; a flat app has no such file.
    const split = await Bun.file(\`\${root}/packages/i18n/catalogs/en/index.ts\`).exists();
    return untranslatedStrings(files, split ? SPLIT_CATALOG : FLAT_CATALOG, sources.memoBlank);
  },
};
`;

const test =
  (): string => `// The rule, driven directly. Failure case first: a guard whose rule silently stopped matching is
// a green gate over the convention it was written to enforce.

import { expect, unitTest } from '@ultimat3/testing';
import { untranslatedStrings } from './untranslated-string';

const file = (source: string) => [{ path: 'apps/web/site/page.tsx', source }];

unitTest('a typed JSX string is refused, and the finding quotes it', () => {
  const findings = untranslatedStrings(file('<h1>Welcome back</h1>'));
  expect(findings).toHaveLength(1);
  expect(findings[0]?.code).toBe('${CODE}');
  expect(findings[0]?.cause).toContain('Welcome back');
});

unitTest('a t() child satisfies it, and so does any other expression', () => {
  expect(untranslatedStrings(file("<h1>{t('site.home.title')}</h1>"))).toEqual([]);
  expect(untranslatedStrings(file('<li class={styles.item}>{row.title}</li>'))).toEqual([]);
});

// The legitimate lookalike, and the one this rule got wrong: a JSX expression NESTS. A mask that
// does not strips the inner \`{ org: … }\` first and reads the unbalanced remnant as prose, so the
// guard reported the very calls it exists to require.
unitTest('a t() call carrying an interpolation object is not typed prose', () => {
  const interpolated = "<h1>{t('app.feed.heading', { org: actor.org.name })}</h1>";
  expect(untranslatedStrings(file(interpolated))).toEqual([]);
  expect(untranslatedStrings(file(\`<span>{t(\\\`plans.\\\${plan}.name\\\`)}</span>\`))).toEqual([]);
});

// The other direction: masking a nested child may not swallow the prose beside it.
unitTest('prose beside an interpolating t() call is still refused', () => {
  const mixed = "<h1>{t('app.feed.heading', { org: actor.org.name })} Welcome back</h1>";
  const findings = untranslatedStrings(file(mixed));
  expect(findings).toHaveLength(1);
  expect(findings[0]?.cause).toContain('Welcome back');
});

// The reason the rule reads a CLOSING tag: a generic type argument is a > followed by source that
// looks exactly like prose, and a pattern reading to the next < reports every one of them.
unitTest('a generic type argument is not a JSX text node', () => {
  const generic = "const [state, setState] = createSignal<SaveState>('idle');\\nconst n = 1;";
  expect(untranslatedStrings(file(generic))).toEqual([]);
});

// An attribute a screen reader speaks is a rendered string; an expression in one is not typed.
unitTest('a typed aria-label is refused, and a t() call in one is not', () => {
  const findings = untranslatedStrings(file('<button aria-label="Download report" />'));
  expect(findings).toHaveLength(1);
  expect(findings[0]?.cause).toContain('aria-label');
  expect(untranslatedStrings(file("<button aria-label={t('app.report.download')} />"))).toEqual([]);
  expect(untranslatedStrings(file("const title = 'Not an attribute';"))).toEqual([]);
});

// Inside \`{…}\` the same words are listed and fail nothing; a key, a class or a unit is not listed.
unitTest('a string typed inside an expression is reported, and only as a warning', () => {
  const page =
    "<p class={open ? 'row is open' : 'row'}>{open ? 'Close it' : t('app.open')}{unit ?? 'kg'}</p>";
  const [finding, ...rest] = untranslatedStrings(file(page));
  expect(rest).toEqual([]);
  expect(finding?.severity).toBe('warning');
  expect(finding?.cause).toContain('Close it');
});

unitTest('one word character is a symbol, not a sentence', () => {
  expect(untranslatedStrings(file('<span>&</span>'))).toEqual([]);
});

unitTest('the fix names the file the key goes in, flat or split', () => {
  expect(untranslatedStrings(file('<h1>Welcome back</h1>'))[0]?.fix).toContain(
    'packages/i18n/catalogs/en.json',
  );
  const split = untranslatedStrings(file('<h1>Welcome back</h1>'), 'en/app.json');
  expect(split[0]?.fix).toContain('en/app.json');
});
`;

/** `guards/untranslated-string.ts` and its test. The directory is the registration. */
export const untranslatedStringGuardFiles = (): readonly GeneratedFile[] => [
  { path: 'guards/untranslated-string.ts', contents: source() },
  { path: 'guards/untranslated-string.test.ts', contents: test() },
];
