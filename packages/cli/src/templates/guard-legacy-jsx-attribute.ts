// The `legacy-jsx-attribute` guard `x new` ships, REPORT ONLY: a native JSX tag takes Solid 2's
// lowercase DOM attribute spelling (`tabindex`), never Solid 1's camelCase alias (`tabIndex`), which
// Solid 2 no longer maps and its JSX types no longer declare. A component's prop is its own API.
// The `solid-2-attribute-case` codemod renames them on the 32.0.0 hop; this holds every later edit.

import { guardCode } from './guard';
import { legacyJsxAttributeTest } from './guard-legacy-jsx-attribute-test';
import { TS_BLANK_SOURCE } from './guard-raw-motion-ts-scan';
import type { GeneratedFile } from './naming';

/** Derived from the guard's name, never a literal: an `X_*` literal here is a FRAMEWORK code. */
const NAME = 'legacy-jsx-attribute';
const CODE = guardCode(NAME);

/** The Solid 1 camelCase DOM spellings, each to the lowercase one Solid 2 passes through. */
export const LEGACY_DOM_ATTRIBUTES: Readonly<Record<string, string>> = {
  autoComplete: 'autocomplete',
  autoFocus: 'autofocus',
  contentEditable: 'contenteditable',
  crossOrigin: 'crossorigin',
  maxLength: 'maxlength',
  minLength: 'minlength',
  noValidate: 'novalidate',
  readOnly: 'readonly',
  spellCheck: 'spellcheck',
  tabIndex: 'tabindex',
};

const legacyTable = (): string =>
  Object.entries(LEGACY_DOM_ATTRIBUTES)
    .map(([from, to]) => `  ${from}: '${to}',`)
    .join('\n');

const source =
  (): string => `// legacy-jsx-attribute: a native JSX tag spells its DOM attributes in lowercase.
// \`x verify\` discovers every file in \`guards/\` and runs its \`guard\` inside the \`boundaries\`
// step — nothing registers this file, so nothing can forget to. A shipped.json "off" row drops it.
//
// Solid 2 maps no attribute alias: \`<input minLength={2}>\` is passed through as written, and its
// JSX types declare only \`minlength\`. A capitalised, member or namespaced tag is a component (or
// \`svg:\`), whose props are its own API, and is never read. Tests are not read; islands are.
// REPORT ONLY (\`severity: 'warning'\`): listed, never red.

import type { Finding, Guard } from '@ultimat3/cli';

/** The app owns the codes its own conventions raise — this one is named for the guard. */
const CODE = '${CODE}';

export interface MarkupFile {
  /** App-root-relative POSIX path, so the finding names the file an author opens. */
  readonly path: string;
  readonly source: string;
}

/** Each Solid 1 spelling, to the one the DOM and Solid 2's JSX types take. */
export const LEGACY: Readonly<Record<string, string>> = {
${legacyTable()}
};

${TS_BLANK_SOURCE}
const lineOf = (text: string, index: number): number => text.slice(0, index).split('\\n').length;

interface Tag {
  readonly name: string;
  /** Where the attributes start, and their text with every brace expression blanked. */
  readonly from: number;
  readonly attrs: string;
}

/**
 * Every opening tag. It ends at the first \`>\` OUTSIDE braces — \`onClick={() => go()}\` holds a
 * \`>\` that closes nothing — and the scan continues after the NAME, so a tag nested in a brace
 * expression is read too. Brace contents are blanked, so \`style={{ tabIndex }}\` is no attribute.
 */
export function openingTags(text: string): readonly Tag[] {
  const tags: Tag[] = [];
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] !== '<') continue;
    const name = /^([A-Za-z][\\w.:-]*)/.exec(text.slice(i + 1, i + 64))?.[1];
    if (name === undefined) continue;
    const from = i + 1 + name.length;
    let depth = 0;
    let end = from;
    let attrs = '';
    for (; end < text.length; end += 1) {
      const ch = text[end] ?? '';
      if (ch === '{') depth += 1;
      else if (ch === '}') depth = Math.max(0, depth - 1);
      else if (depth === 0 && (ch === '>' || ch === '<')) break;
      attrs += depth > 0 || ch === '}' ? (ch === '\\n' ? '\\n' : ' ') : ch;
    }
    tags.push({ name, from, attrs });
    i = from - 1;
  }
  return tags;
}

/** A native tag: a lowercase letter first, no member dot, no namespace colon. */
const NATIVE = /^[a-z][\\w-]*$/;
const ATTRIBUTE = /(?<![\\w-])([A-Za-z][\\w-]*)(?=\\s*=|\\s|\\/|$)/g;

/** Pure — the caller does the I/O — so the rule is testable without a filesystem. */
export function legacyAttributes(files: readonly MarkupFile[]): readonly Finding[] {
  const findings: Finding[] = [];
  for (const file of files) {
    const text = blankScript(file.source, true);
    for (const tag of openingTags(text)) {
      if (!NATIVE.test(tag.name)) continue;
      for (const match of tag.attrs.matchAll(ATTRIBUTE)) {
        const spelling = match[1] ?? '';
        if (!Object.hasOwn(LEGACY, spelling)) continue;
        const lower = LEGACY[spelling];
        const at = \`\${file.path}:\${lineOf(text, tag.from + match.index)}\`;
        findings.push({
          code: CODE,
          cause: \`\${at} writes \${spelling} on <\${tag.name}>: Solid 2 maps no attribute alias, so it passes the Solid 1 spelling through as written, and its JSX types declare only \${lower}\`,
          fix: \`rename \${spelling} to \${lower} on the <\${tag.name}> at \${at} — then: x verify --only boundaries\`,
          at,
        });
      }
    }
  }
  return findings;
}

export const guard: Guard = {
  summary: 'a native JSX tag spells its DOM attributes in lowercase, as Solid 2 takes them',
  // REPORT ONLY: warnings on the \`boundaries\` step; a shipped.json "error" row gates it.
  severity: 'warning',
  async check(_root, sources) {
    const files: MarkupFile[] = [];
    // ONE glob per root: a brace alternative holding a \`/\` matches nothing on Bun 1.4.
    for (const pattern of ['apps/*/{site,app,shared}/**/*.tsx', 'packages/*/src/**/*.tsx']) {
      for (const file of await sources.files(pattern)) {
        if (/\\.(?:test|spec)\\.tsx$/.test(file.path)) continue;
        files.push({ path: file.path, source: file.text });
      }
    }
    return legacyAttributes(files);
  },
};
`;

/** `guards/legacy-jsx-attribute.ts` and its test. No index, no registry — the directory registers it. */
export const legacyJsxAttributeGuardFiles = (): readonly GeneratedFile[] => [
  { path: `guards/${NAME}.ts`, contents: source() },
  { path: `guards/${NAME}.test.ts`, contents: legacyJsxAttributeTest(CODE) },
];
