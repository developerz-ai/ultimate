// The `dialog-light-dismiss` guard `x new` ships, REPORT ONLY: a raw `<dialog>` closes on Esc and an
// outside click (`closedby="any"`, or a commented opt-out), and its own box carries no padding a
// backdrop-click fallback would read as outside. Promoted from two apps' copies.

import { guardCode } from './guard';
import { dialogLightDismissTest } from './guard-dialog-light-dismiss-test';
import { TS_BLANK_SOURCE } from './guard-raw-motion-ts-scan';
import type { GeneratedFile } from './naming';

/** Derived from the guard's name, never a literal: an `X_*` literal here is a FRAMEWORK code. */
const NAME = 'dialog-light-dismiss';
const CODE = guardCode(NAME);

const source =
  (): string => `// dialog-light-dismiss: every modal closes on a click outside it and on Esc.
// \`x verify\` discovers every file in \`guards/\` and runs its \`guard\` inside the \`boundaries\`
// step — nothing registers this file, so nothing can forget to. A shipped.json "off" row drops it.
//
// Two halves of one promise:
//   1. A raw \`<dialog>\` in a rendered \`.tsx\` carries \`closedby="any"\`: the browser then closes it
//      on a backdrop click and on Esc by itself. The one way out is \`data-dismiss="explicit"\` WITH
//      a comment saying why (a destructive confirm: a stray click must not dismiss it) — an
//      unexplained opt-out is how a rule quietly stops existing. \`<Dialog>\` and \`<ConfirmDialog>\`
//      from \`@ultimat3/ui\` already close on Esc and an outside press, and are not raw dialogs.
//   2. The dialog's own class carries no padding. A backdrop-click fallback for a browser without
//      \`closedby\` reads "the click's target IS the dialog" as outside — true only when an inner
//      panel covers the whole box, so a padded strip closes the dialog under the pointer.
//      Best-effort: followed only through \`class={styles.x}\` to the CSS module the file imports.
// REPORT ONLY (\`severity: 'warning'\`): listed, never red.

import type { Finding, Guard, GuardSources } from '@ultimat3/cli';

/** The app owns the codes its own conventions raise — this one is named for the guard. */
const CODE = '${CODE}';

export interface DialogFile {
  /** App-root-relative POSIX path, so the finding names the file an author opens. */
  readonly path: string;
  readonly source: string;
}

export interface DialogFindingsInput {
  /** The rendered \`.tsx\` files. */
  readonly files: readonly DialogFile[];
  /** Resolved stylesheet path → its text, for the modules those files import. */
  readonly sheets: ReadonlyMap<string, string>;
}

const CLOSED_BY_ANY = /(?:^|\\s)closedby\\s*=\\s*(?:"any"|'any'|\\{\\s*["'\`]any["'\`]\\s*\\})/;
const EXPLICIT =
  /(?:^|\\s)data-dismiss\\s*=\\s*(?:"explicit"|'explicit'|\\{\\s*["'\`]explicit["'\`]\\s*\\})/;
/** How far above the tag the reason for an explicit dialog may sit. */
const REASON_WINDOW = 400;
/** \`class={styles.dialog}\` (or inside a template): the module binding and the class name. */
const MODULE_CLASS = /(?:^|\\s)class\\s*=\\s*\\{[^}]*?\\b(\\w+)\\.(\\w+)\\b/;
/** A zero padding, any spelling: \`0\`, \`0px\`, \`0 0\`, \`0rem 0\`. */
const ZERO = /^0(?:px|rem|em)?(?:\\s+0(?:px|rem|em)?){0,3}$/;

${TS_BLANK_SOURCE}
const lineOf = (text: string, index: number): number => text.slice(0, index).split('\\n').length;

/**
 * Whether \`source\` holds a real comment between \`from\` and \`to\`: a \`//\` or \`/*\` that
 * \`blankScript\` blanked, so the \`//\` inside \`data-help="https://…"\` is no reason.
 */
function commented(source: string, blanked: string, from: number, to: number): boolean {
  for (const marker of source.slice(from, to).matchAll(/\\/\\/|\\/\\*/g)) {
    const at = from + marker.index;
    if (blanked[at] !== source[at]) return true;
  }
  return false;
}

interface Tag {
  readonly name: string;
  readonly attrs: string;
  readonly index: number;
  readonly end: number;
}

/**
 * Every opening tag. It ends at the first \`>\` OUTSIDE braces and quotes — \`onClose={() => x()}\`
 * holds a \`>\` that closes nothing — and the scan continues after the NAME, so a tag nested in a
 * brace expression is seen too.
 */
function openingTags(text: string): readonly Tag[] {
  const tags: Tag[] = [];
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] !== '<') continue;
    const name = /^([A-Za-z][\\w.:-]*)/.exec(text.slice(i + 1, i + 64))?.[1];
    if (name === undefined) continue;
    const from = i + 1 + name.length;
    let depth = 0;
    let quote = '';
    let end = from;
    for (; end < text.length; end += 1) {
      const ch = text[end];
      if (quote !== '') {
        if (ch === quote) quote = '';
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '\`') quote = ch;
      else if (ch === '{') depth += 1;
      else if (ch === '}') depth -= 1;
      else if (depth === 0 && (ch === '>' || ch === '<')) break;
    }
    tags.push({ name, attrs: text.slice(from, end), index: i, end: end + 1 });
    i = from - 1;
  }
  return tags;
}

/** The balanced \`{…}\` whose opener sits at \`open\`, without its braces; \`undefined\` if unclosed. */
function groupAt(text: string, open: number): string | undefined {
  let depth = 0;
  for (let index = open; index < text.length; index += 1) {
    if (text[index] === '{') depth += 1;
    else if (text[index] === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(open + 1, index);
    }
  }
  return undefined;
}

/** \`./x.module.scss\` imported by \`apps/web/app/a/b.tsx\` → \`apps/web/app/a/x.module.scss\`. */
export function resolveSheet(from: string, specifier: string): string {
  const parts = from.split('/').slice(0, -1);
  for (const part of specifier.split('/')) {
    if (part === '.' || part === '') continue;
    if (part === '..') parts.pop();
    else parts.push(part);
  }
  return parts.join('/');
}

/** \`import styles from './x.module.scss'\` → binding → specifier. */
export function moduleImports(source: string): ReadonlyMap<string, string> {
  const out = new Map<string, string>();
  for (const match of source.matchAll(
    /import\\s+(\\w+)\\s+from\\s+['"](\\.{1,2}\\/[^'"]+\\.module\\.scss)['"]/g,
  )) {
    out.set(match[1] ?? '', match[2] ?? '');
  }
  return out;
}

/** One rule body of \`.name\` and where it starts in the sheet, so a finding names its line. */
interface DeclarationSpan {
  readonly text: string;
  readonly offset: number;
}

/**
 * The declarations of \`.name\`'s own rules — nested blocks (\`&[open]\`, a media query) blanked to
 * a \`;\` and spaces, so every offset into a span is still an offset into the sheet.
 */
export function ownDeclarationSpans(
  scss: string,
  name: string,
  memo?: GuardSources['memoBlank'],
): readonly DeclarationSpan[] {
  const text = blankScriptComments(scss, memo);
  const selector = new RegExp(\`(?:^|[\\\\s,}])\\\\.\${name}(?![\\\\w-])\\\\s*\\\\{\`, 'g');
  const spans: DeclarationSpan[] = [];
  for (const match of text.matchAll(selector)) {
    const open = match.index + match[0].length - 1;
    const body = groupAt(text, open);
    if (body === undefined) continue;
    // Nested rules out, innermost first: what stays is this rule's own declarations.
    let flat = body;
    for (let pass = 0; pass < 20 && /\\{[^{}]*\\}/.test(flat); pass += 1) {
      flat = flat.replaceAll(
        /[^;{}]*\\{[^{}]*\\}/g,
        (nested) => \`;\${nested.slice(1).replaceAll(/[^\\n]/g, ' ')}\`,
      );
    }
    spans.push({ text: flat, offset: open + 1 });
  }
  return spans;
}

/** A non-zero \`padding\` (or a side of it) and its offset in \`declarations\`, or \`undefined\`. */
function paddingIn(
  declarations: string,
): { readonly text: string; readonly index: number } | undefined {
  for (const match of declarations.matchAll(/(?:^|[;\\s])(padding(?:-[\\w-]+)?)\\s*:\\s*([^;]+)/g)) {
    const value = (match[2] ?? '').trim();
    const index = match.index + match[0].indexOf(match[1] ?? '');
    if (!ZERO.test(value)) return { text: \`\${match[1]}: \${value}\`, index };
  }
  return undefined;
}

/** A non-zero \`padding\` (or a side of it) among a rule's own declarations, or \`undefined\`. */
export const paddingOf = (declarations: string): string | undefined =>
  paddingIn(declarations)?.text;

/** The first non-zero padding of \`.name\` and the sheet line it is declared on. */
function paddingAt(
  scss: string,
  name: string,
  memo?: GuardSources['memoBlank'],
): { readonly text: string; readonly line: number } | undefined {
  for (const span of ownDeclarationSpans(scss, name, memo)) {
    const found = paddingIn(span.text);
    if (found === undefined) continue;
    return { text: found.text, line: lineOf(scss, span.offset + found.index) };
  }
  return undefined;
}

/** Pure — the caller does the I/O — so the rule is testable without a filesystem. */
export function dialogsWithoutLightDismiss(
  input: DialogFindingsInput,
  memo?: GuardSources['memoBlank'],
): readonly Finding[] {
  const findings: Finding[] = [];
  for (const file of input.files) {
    const text = blankScriptComments(file.source, memo);
    const imports = moduleImports(text);
    for (const tag of openingTags(text)) {
      if (tag.name !== 'dialog') continue;
      const at = \`\${file.path}:\${lineOf(text, tag.index)}\`;
      if (EXPLICIT.test(tag.attrs)) {
        if (!commented(file.source, text, Math.max(0, tag.index - REASON_WINDOW), tag.end)) {
          findings.push({
            code: CODE,
            cause: \`\${at} opts out with data-dismiss="explicit" and says nothing about why — an unexplained opt-out is how light dismiss quietly stops being the rule\`,
            fix: \`write the reason in a comment right above the <dialog> in \${file.path} (a destructive confirm: a stray click must not dismiss it), or drop data-dismiss and add closedby="any" — then: x verify --only boundaries\`,
            at,
          });
        }
      } else if (!CLOSED_BY_ANY.test(tag.attrs)) {
        findings.push({
          code: CODE,
          cause: \`\${at} renders a <dialog> without closedby="any" — a click on the backdrop leaves it open, so the reader hunts for a close button a modal never needed\`,
          fix: \`add closedby="any" to the <dialog> in \${file.path}, or render <Dialog> from '@ultimat3/ui', which closes on Esc and an outside press; a dialog a stray click must not close takes data-dismiss="explicit" with a comment saying why — then: x verify --only boundaries\`,
          at,
        });
      }
      const klass = MODULE_CLASS.exec(tag.attrs);
      const specifier = klass === null ? undefined : imports.get(klass[1] ?? '');
      if (klass === null || specifier === undefined) continue;
      const sheetPath = resolveSheet(file.path, specifier);
      const sheet = input.sheets.get(sheetPath);
      if (sheet === undefined) continue;
      const padding = paddingAt(sheet, klass[2] ?? '', memo);
      if (padding === undefined) continue;
      const declared = \`\${sheetPath}:\${padding.line}\`;
      findings.push({
        code: CODE,
        cause: \`\${declared} gives the dialog class .\${klass[2]} (\${at}) \\\`\${padding.text}\\\` — a backdrop-click fallback reads a click whose target is the dialog itself as outside, so the padded strip inside it closes the dialog under the reader's pointer\`,
        fix: \`set padding: 0 on .\${klass[2]} at \${declared} and move the padding to an inner panel that covers the whole box (a .panel child holding it) — then: x verify --only boundaries\`,
        at: declared,
      });
    }
  }
  return findings;
}

export const guard: Guard = {
  summary: 'every <dialog> closes on a click outside it: closedby="any", and no padding on the box',
  // REPORT ONLY: warnings on the \`boundaries\` step; a shipped.json "error" row gates it.
  severity: 'warning',
  async check(_root, sources) {
    const files: DialogFile[] = [];
    // ONE glob per root: a brace alternative holding a \`/\` matches nothing on Bun 1.4.
    for (const pattern of ['apps/*/{site,app,shared}/**/*.tsx', 'packages/*/src/**/*.tsx']) {
      for (const file of await sources.files(pattern)) {
        if (/\\.(?:test|spec)\\.tsx$/.test(file.path)) continue;
        files.push({ path: file.path, source: file.text });
      }
    }
    const sheets = new Map<string, string>();
    for (const file of files) {
      if (!file.source.includes('<dialog')) continue;
      for (const specifier of moduleImports(file.source).values()) {
        const path = resolveSheet(file.path, specifier);
        const [sheet] = sheets.has(path) ? [] : await sources.files(path);
        if (sheet !== undefined) sheets.set(path, sheet.text);
      }
    }
    return dialogsWithoutLightDismiss({ files, sheets }, sources.memoBlank);
  },
};
`;

/** `guards/dialog-light-dismiss.ts` and its test. No index, no registry — the directory registers it. */
export const dialogLightDismissGuardFiles = (): readonly GeneratedFile[] => [
  { path: `guards/${NAME}.ts`, contents: source() },
  { path: `guards/${NAME}.test.ts`, contents: dialogLightDismissTest(CODE) },
];
