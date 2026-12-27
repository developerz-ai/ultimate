// The `legacy-jsx-attribute` shipped guard, report-only by default, an error in a new app: a native
// JSX tag takes Solid 2's lowercase DOM spelling (`tabindex`), never Solid 1's camelCase alias,
// which Solid 2 no longer maps. A component's prop is its own API. `solid-2-attribute-case` renames
// them on the hop across 32.0.0 (from 33.1.0); this holds every later edit.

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
// \`svg:\`), whose props are its own API, and is never read; so is a \`prop:\` binding. Tests
// are not read; islands are. REPORT ONLY by default (\`severity: 'warning'\`): a \`"error"\` row in
// \`guards/shipped.json\` gates it, and \`x new\` writes that row into every new app.

import type { Finding, Guard, GuardSources } from '@ultimat3/cli';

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
/** Where each line starts, once per file: a finding's line is a binary search, never a re-split. */
const lineStarts = (text: string): readonly number[] => {
  const starts = [0];
  for (let i = text.indexOf('\\n'); i !== -1; i = text.indexOf('\\n', i + 1)) starts.push(i + 1);
  return starts;
};

const lineAt = (starts: readonly number[], index: number): number => {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if ((starts[mid] ?? 0) <= index) low = mid;
    else high = mid - 1;
  }
  return low + 1;
};

/** The \`}\` closing each \`{\`, in one pass: a tag's scan jumps a brace group whole. */
function closers(text: string): Int32Array {
  const close = new Int32Array(text.length).fill(-1);
  const open: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '{') open.push(i);
    else if (text[i] === '}') {
      const at = open.pop();
      if (at !== undefined) close[at] = i;
    }
  }
  return close;
}

/** Words an element may follow: after any other word, \`<\` is a type argument or a comparison. */
const BEFORE_JSX = /^(?:return|yield|await|case|default|else|in|of|typeof|void|do|throw|delete)$/;

/** Whether the \`<\` at \`at\` can open an element: \`Box<T>\` and \`a < b\` cannot. */
function jsxPosition(text: string, at: number): boolean {
  let i = at - 1;
  while (i >= 0 && /\\s/.test(text[i] ?? '')) i -= 1;
  const before = text[i] ?? '';
  if (before === ')' || before === ']') return false;
  if (!/[\\w$]/.test(before)) return true;
  let start = i;
  while (start > 0 && /[\\w$]/.test(text[start - 1] ?? '')) start -= 1;
  return BEFORE_JSX.test(text.slice(start, i + 1));
}

interface Attribute {
  /** The whole name as written: \`prop:readOnly\` is never \`readOnly\`. */
  readonly name: string;
  readonly at: number;
}

interface Tag {
  readonly name: string;
  readonly attributes: readonly Attribute[];
}

const NAME_AT = /[A-Za-z][\\w.:-]*/y;

/**
 * Every opening tag and its own attribute names. It ends at the first \`>\` OUTSIDE braces —
 * \`onClick={() => go()}\` holds a \`>\` that closes nothing — and a brace group is jumped whole, so
 * \`style={{ tabIndex }}\` is no attribute. The scan resumes after the NAME, so a tag nested in a
 * brace is read too, once. A generic (\`<T extends X>\`, \`<T,>\`) is no tag.
 */
export function openingTags(text: string): readonly Tag[] {
  const close = closers(text);
  const tags: Tag[] = [];
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] !== '<' || !jsxPosition(text, i)) continue;
    NAME_AT.lastIndex = i + 1;
    const name = NAME_AT.exec(text)?.[0];
    if (name === undefined) continue;
    const from = i + 1 + name.length;
    const attributes: Attribute[] = [];
    let generic = false;
    for (let end = from; end < text.length; ) {
      const ch = text[end] ?? '';
      if (ch === '{') {
        const stop = close[end] ?? -1;
        end = stop === -1 ? text.length : stop + 1;
      } else if (ch === '>' || ch === '<') break;
      else if (/[A-Za-z]/.test(ch) && /[\\s}]/.test(text[end - 1] ?? '')) {
        NAME_AT.lastIndex = end;
        const attribute = NAME_AT.exec(text)?.[0] ?? ch;
        if (attributes.length === 0 && attribute === 'extends') generic = true;
        attributes.push({ name: attribute, at: end });
        end += attribute.length;
      } else {
        if (ch === ',' && attributes.length === 0) generic = true;
        end += 1;
      }
    }
    if (!generic) tags.push({ name, attributes });
    i = from - 1;
  }
  return tags;
}

/** A native tag: a lowercase letter first, no member dot, no namespace colon. */
const NATIVE = /^[a-z][\\w-]*$/;

/** Pure — the caller does the I/O — so the rule is testable without a filesystem. */
export function legacyAttributes(
  files: readonly MarkupFile[],
  memo?: GuardSources['memoBlank'],
): readonly Finding[] {
  const findings: Finding[] = [];
  for (const file of files) {
    const text = blankScriptCode(file.source, memo);
    const starts = lineStarts(text);
    for (const tag of openingTags(text)) {
      if (!NATIVE.test(tag.name)) continue;
      for (const { name: spelling, at: index } of tag.attributes) {
        if (!Object.hasOwn(LEGACY, spelling)) continue;
        const lower = LEGACY[spelling];
        const at = \`\${file.path}:\${lineAt(starts, index)}\`;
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
    for (const pattern of [
      'apps/*/{site,app,shared}/**/*.{tsx,jsx}',
      'packages/*/src/**/*.{tsx,jsx}',
    ]) {
      for (const file of await sources.files(pattern)) {
        if (/\\.(?:test|spec)\\.[jt]sx$/.test(file.path)) continue;
        files.push({ path: file.path, source: file.text });
      }
    }
    return legacyAttributes(files, sources.memoBlank);
  },
};
`;

/** `guards/legacy-jsx-attribute.ts` and its test. No index, no registry — the directory registers it. */
export const legacyJsxAttributeGuardFiles = (): readonly GeneratedFile[] => [
  { path: `guards/${NAME}.ts`, contents: source() },
  { path: `guards/${NAME}.test.ts`, contents: legacyJsxAttributeTest(CODE) },
];
