// Solid 2 passes native DOM attributes through as written, so a Solid 1 camelCase spelling is
// silently ignored by the browser. Flag those on native tags only; a component prop is its own API
// and stays exactly as written.

import { guardCode } from './guard';
import type { GeneratedFile } from './naming';

/** Derived from the guard's name, never a literal: an `X_*` literal here is a FRAMEWORK code. */
const NAME = 'legacy-jsx-attribute';
const CODE = guardCode(NAME);

const source =
  (): string => `// legacy-jsx-attribute: a native tag's DOM attributes are the lowercase HTML spellings.
// \`x verify\` discovers every file in \`guards/\` and runs its \`guard\` inside the \`boundaries\`
// step — nothing registers this file, so nothing can forget to. Delete it to drop the rule.
//
// Why: Solid 2 passes attributes through as written, so \`minLength\` on a native \`<input>\` never
// reaches the DOM as \`minlength\`. No type fails and the build stays green: the constraint is
// silently gone. Migrate with the \`solid-2-attribute-case\` codemod from \`x upgrade --to 32.0.0\`.
// A capitalized or imported component gets its props as written; only a lowercase native tag,
// whose initial is a letter with a lowercase form, is checked.
// Read: \`{apps,packages}/**/*.{ts,tsx}\`, never a test or an island fixture.

import type { Finding, Guard } from '@ultimat3/cli';

/** The app owns the codes its own conventions raise — this one is named for the guard. */
const CODE = '${CODE}';

export interface MarkupFile {
  /** App-root-relative POSIX path, so the finding names the file an author opens. */
  readonly path: string;
  /** The file's source; legacy attributes are matched on the source, not on a compiled bundle. */
  readonly text: string;
}

/** The Solid 1 DOM spellings Solid 2 no longer maps, paired with the spelling the DOM accepts. */
const LEGACY: Readonly<Record<string, string>> = {
  minLength: 'minlength',
  maxLength: 'maxlength',
  tabIndex: 'tabindex',
  autoComplete: 'autocomplete',
  readOnly: 'readonly',
  autoFocus: 'autofocus',
  spellCheck: 'spellcheck',
  contentEditable: 'contenteditable',
  crossOrigin: 'crossorigin',
  noValidate: 'novalidate',
};
const NAMES = Object.keys(LEGACY);
const ATTRIBUTE = new RegExp('\\\\s(' + NAMES.join('|') + ')(?=\\\\s|=|\\\\/?>)', 'g');
/** A native element's opening tag: a lowercase initial with a lowercase form, never a component. */
const OPENING = /<([a-z][a-z0-9-]*)\\b[^>]*>/g;
const TEST = /\\.(?:test|spec)\\.[cm]?[jt]sx?$/;
const ISLAND = /\\.island\\.tsx$/;

/** Comments and string bodies blanked IN PLACE, so a line number still points at the source. */
const blank = (text: string): string =>
  text
    .replaceAll(/\\/\\*[\\s\\S]*?\\*\\//g, (match) => match.replaceAll(/[^\\n]/g, ' '))
    .replaceAll(/(?<![:\\w])\\/\\/[^\\n]*/g, (match) => ' '.repeat(match.length))
    .replaceAll(/'(?:[^'\\n]|\\.)*'|\"(?:[^\"\\n]|\\.)*\"/g, (match) =>
      match.replaceAll(/[^\\n]/g, ' '),
    );

const lineOf = (text: string, index: number): number => text.slice(0, index).split('\\n').length;

export interface LegacyAttribute {
  readonly path: string;
  readonly line: number;
  readonly spelling: string;
  readonly replacement: string;
}

/**
 * One finding per legacy attribute on a native tag. Only a lowercase initial is native: a
 * capitalized component's prop is its own API and is never a DOM attribute to rename.
 */
export function legacyAttributes(files: readonly MarkupFile[]): readonly LegacyAttribute[] {
  const found: LegacyAttribute[] = [];
  for (const file of files) {
    if (TEST.test(file.path) || ISLAND.test(file.path)) continue;
    const text = blank(file.text);
    for (const tag of text.matchAll(OPENING)) {
      const opening = tag[0];
      const offset = tag.index;
      if (opening === undefined || offset === undefined) continue;
      for (const match of opening.matchAll(ATTRIBUTE)) {
        const spelling = match[1];
        if (spelling === undefined) continue;
        const replacement = LEGACY[spelling];
        if (replacement === undefined) continue;
        const at = offset + (match.index ?? 0);
        found.push({ path: file.path, line: lineOf(text, at), spelling, replacement });
      }
    }
  }
  return found;
}

export const guard: Guard = {
  summary: 'native JSX uses the lowercase DOM attribute spellings Solid 2 passes through',
  async check(_root, sources) {
    // The run's ONE read of the source: every guard asking for this glob shares the walk.
    const code = await sources.files('{apps,packages}/**/*.{ts,tsx}');
    return legacyAttributes(code.map((file) => ({ path: file.path, text: file.text }))).map(
      ({ path, line, spelling, replacement }): Finding => {
        const at = \`\${path}:\${line}\`;
        return {
          code: CODE,
          at,
          cause: \`\${at} puts \\\`\${spelling}\\\` on a native tag; Solid 2 passes it through as written, so the browser never sees \\\`\${replacement}\\\` and the constraint is silently gone\`,
          fix: \`run the solid-2-attribute-case codemod from x upgrade --to 32.0.0 at \${at}, or rename \${spelling} to \${replacement} on that native tag — then: x verify --only boundaries\`,
        };
      },
    );
  },
};
`;

const test =
  (): string => `// Failure case first: a guard whose rule silently stopped matching is a green gate over the
// convention it was written to enforce. These cases are the rule, driven through the gate's seam.

import { describe, expect, test } from 'bun:test';
import { shippedGuardFindings } from './shipped-guard-support';

const PAGE = 'apps/web/app/form/page.tsx';

describe('unit · shipped guard · legacy-jsx-attribute', () => {
  test('legacy spellings on native tags are X_LEGACY_JSX_ATTRIBUTE at their lines', async () => {
    const findings = await shippedGuardFindings('${NAME}', {
      [PAGE]: [
        'export function Form() {',
        '  return <input minLength={3} maxLength={12} />;',
        '}',
        '',
      ].join('\\n'),
    });
    expect(findings.map((finding) => [finding.code, finding.at])).toEqual([
      ['${CODE}', \`\${PAGE}:2\`],
      ['${CODE}', \`\${PAGE}:2\`],
    ]);
    expect(findings[0]?.cause).toContain('minLength');
    expect(findings[0]?.fix).toContain('solid-2-attribute-case');
  });

  test('component props, lowercase attributes, comments, tests and islands are silent', async () => {
    const findings = await shippedGuardFindings('${NAME}', {
      [PAGE]: [
        'export function Form() {',
        '  return (',
        '    <>',
        '      <TextInput minLength={3} tabIndex={0} />;',
        '      <input minlength={3} maxlength={12} class="x" />;',
        '      <div role="option" tabIndex={-1} />;',
        '      {/* <input minLength={3} /> */}',
        '      // <input readOnly /> is the old spelling',
        '    </>',
        '  );',
        '}',
        '',
      ].join('\\n'),
    });
    expect(findings.map((finding) => finding.at)).toEqual([\`\${PAGE}:6\`]);
    expect(
      await shippedGuardFindings('${NAME}', {
        'apps/web/app/form/page.test.tsx': 'const x = <input minLength={3} />;',
        'apps/web/app/form/form.island.tsx': 'const x = <input maxLength={3} />;',
      }),
    ).toEqual([]);
  });

  test('a legacy spelling in a string is not a finding', async () => {
    expect(
      await shippedGuardFindings('${NAME}', {
        [PAGE]: 'export const label = \'minLength={3}\';',
      }),
    ).toEqual([]);
  });
});
`;

/** `guards/legacy-jsx-attribute.ts` and its test. No index, no registry — the directory registers it. */
export const legacyJsxAttributeGuardFiles = (): readonly GeneratedFile[] => [
  { path: `guards/${NAME}.ts`, contents: source() },
  { path: `guards/${NAME}.test.ts`, contents: test() },
];
