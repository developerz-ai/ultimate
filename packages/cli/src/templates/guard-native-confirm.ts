// The `native-confirm` guard `x new` ships: no app code asks a destructive question through
// `window.confirm(`. The browser's box holds focus on OK, so a stray Enter confirms; it cannot be
// styled, translated or refused, and it blocks the page. `ConfirmDialog` from `@ultimat3/ui` is the
// one way. A `// why:` on the call's line, or the line above it, admits a call that is not that.

import { guardCode } from './guard';
import { LOCAL_BINDING_SOURCE } from './guard-local-binding';
import type { GeneratedFile } from './naming';

/** Derived from the guard's name, never a literal: an `X_*` literal here is a FRAMEWORK code. */
const NAME = 'native-confirm';
const CODE = guardCode(NAME);

const source =
  (): string => `// native-confirm: a destructive question is a ConfirmDialog, never window.confirm(.
// \`x verify\` discovers every file in \`guards/\` and runs its \`guard\` inside the \`boundaries\`
// step — nothing registers this file, so nothing can forget to. A shipped.json "off" row drops it.
//
// Why: the browser's confirm box focuses OK, so the Enter that opened it confirms it; it cannot be
// translated, styled or refused, and it blocks the page while it is up. \`ConfirmDialog\` from
// \`@ultimat3/ui\` focuses Cancel, posts natively with scripting off and stays open on a refusal.
// Read: a bare, \`window.\`, \`self.\` or \`globalThis.\` \`confirm(\` in a \`*.island.tsx\` or anywhere
// under \`apps/web/\`. Not read: a bare \`confirm(\` in a file that binds its own \`confirm\`
// (declared, imported, a parameter, destructured). Admitted: a \`// why:\` on the line or above it.

import type { Finding, Guard, GuardSources } from '@ultimat3/cli';

/** The app owns the codes its own conventions raise — this one is named for the guard. */
const CODE = '${CODE}';

export interface SourceFile {
  /** App-root-relative POSIX path, so the finding names the file an author opens. */
  readonly path: string;
  readonly source: string;
}

const CALL = /(?<![\\w$.])(?<!function\\s+)(?:(?:globalThis|window|self)\\s*\\.\\s*)?confirm\\s*\\(/g;
const WHY = /\\/\\/\\s*why:/;

${LOCAL_BINDING_SOURCE}

/**
 * Comments and string bodies blanked IN PLACE, so a line number still points at the source. A
 * string keeps its quotes: \`label = 'x'\` still ends its line on a value (see \`memberStart\`).
 */
const blank = (text: string): string =>
  text
    .replaceAll(/\\/\\*[\\s\\S]*?\\*\\//g, (match) => match.replaceAll(/[^\\n]/g, ' '))
    .replaceAll(/(?<![:\\w])\\/\\/[^\\n]*/g, (match) => ' '.repeat(match.length))
    .replaceAll(/'(?:[^'\\\\\\n]|\\\\.)*'|"(?:[^"\\\\\\n]|\\\\.)*"|\`(?:[^\`\\\\]|\\\\.)*\`/g, (match) =>
      [match.slice(0, 1), match.slice(1, -1).replaceAll(/[^\\n]/g, ' '), match.slice(-1)].join(''),
    );

/** Words that may stand between a class or object member's start and its name. */
const MODIFIERS = /(?:\\b(?:async|static|public|private|protected|override|get|set)|\\*)\\s*$/;

/** A line ending on one of these is a complete field, so ASI ends it: a value, never an operator. */
const ENDS_VALUE = /[\\w$)\\]'"\`]/;

/**
 * Where \`confirm\` at \`at\` stands where a member is declared, modifiers aside: after \`{\`, \`}\`,
 * \`;\`, \`,\` or the file's start (\`'delimited'\`), or first on a line after one ending on a value,
 * a semicolonless field such as \`value = 1\` (\`'line'\`). \`ok ? confirm(x) : { … }\` follows a
 * \`?\`: a call.
 */
function memberStart(text: string, at: number): 'delimited' | 'line' | undefined {
  let before = text.slice(0, at);
  for (let found = MODIFIERS.exec(before); found !== null; found = MODIFIERS.exec(before)) {
    before = before.slice(0, found.index);
  }
  const trimmed = before.trimEnd();
  const last = trimmed.at(-1);
  if (last === undefined || '{};,'.includes(last)) return 'delimited';
  return before.slice(trimmed.length).includes('\\n') && ENDS_VALUE.test(last) ? 'line' : undefined;
}

/**
 * Whether the \`(\` at \`open\` begins a method DEFINITION's parameters: its \`)\` is followed by a body
 * \`{\`, or by a return type that reaches one before the statement ends. A call is followed by
 * anything else — \`ok ? confirm(x) : no;\` has a \`:\` and no body.
 */
function definesMethod(text: string, at: number, open: number): boolean {
  const start = memberStart(text, at);
  if (start === undefined) return false;
  let depth = 0;
  let close = open;
  for (; close < text.length; close += 1) {
    if (text[close] === '(') depth += 1;
    else if (text[close] === ')' && --depth === 0) break;
  }
  const rest = text.slice(close + 1, close + 200);
  // After ASI the body opens on the \`)\`'s line: \`confirm(x)\` then a \`{ … }\` block is a call.
  const after = start === 'line' ? rest.replace(/^[ \\t]*/, '') : rest.trimStart();
  if (after.startsWith('{')) return true;
  return after.startsWith(':') && (/^[^;,\\n]*/.exec(after)?.[0] ?? '').includes('{');
}

/** Pure — the caller does the I/O — so the rule is testable without a filesystem. */
export function nativeConfirms(
  files: readonly SourceFile[],
  memo?: GuardSources['memoBlank'],
): readonly Finding[] {
  const findings: Finding[] = [];
  for (const file of files) {
    const lines = file.source.split('\\n');
    const text = memo?.(blank, file.source) ?? blank(file.source);
    const local = bindsLocally(text, 'confirm');
    for (const match of text.matchAll(CALL)) {
      // A bare call to the file's own \`confirm\` is not the dialog; \`window.confirm(\` always is.
      if (local && match[0].startsWith('confirm')) continue;
      // \`confirm(input) {\` and \`confirm(x): T {\` DEFINE a method of that name; neither asks.
      if (
        match[0].startsWith('confirm') &&
        definesMethod(text, match.index, match.index + match[0].length - 1)
      ) {
        continue;
      }
      const line = text.slice(0, match.index).split('\\n').length;
      if (WHY.test(lines[line - 1] ?? '') || WHY.test(lines[line - 2] ?? '')) continue;
      const at = \`\${file.path}:\${line}\`;
      findings.push({
        code: CODE,
        cause: \`\${at} asks with confirm(), whose OK holds focus — a stray Enter confirms — and which cannot be translated or refused\`,
        fix: \`replace the confirm() at \${at} with <ConfirmDialog> from '@ultimat3/ui' (action= for a native post, onConfirm= in an island) — or add a // why: comment on that line naming why it is not a destructive question — then: x verify --only boundaries\`,
        at,
      });
    }
  }
  return findings;
}

/** The files the rule reads: islands anywhere, and all of \`apps/web/\`; never a test. */
export const readsFile = (path: string): boolean =>
  !/\\.test\\.tsx?$/.test(path) && (path.endsWith('.island.tsx') || path.startsWith('apps/web/'));

export const guard: Guard = {
  summary: 'a destructive question is a ConfirmDialog, never window.confirm()',
  async check(_root, sources) {
    // The run's ONE read of the source: every guard asking for this glob shares the walk.
    const code = await sources.files('{apps,packages}/**/*.{ts,tsx}');
    return nativeConfirms(
      code
        .filter((file) => readsFile(file.path))
        .map((file) => ({ path: file.path, source: file.text })),
      sources.memoBlank,
    );
  },
};
`;

const test =
  (): string => `// The rule, driven directly. Failure case first: a guard whose rule silently stopped matching is
// a green gate over the convention it was written to enforce.

import { expect, unitTest } from '@ultimat3/testing';
import { nativeConfirms, readsFile } from './native-confirm';

const file = (source: string) => [{ path: 'apps/web/app/posts/delete.island.tsx', source }];

unitTest('a bare confirm( is refused, and the finding names the line', () => {
  const findings = nativeConfirms(file("const a = 1;\\nif (confirm('Delete?')) remove();"));
  expect(findings).toHaveLength(1);
  expect(findings[0]?.code).toBe('${CODE}');
  expect(findings[0]?.at).toBe('apps/web/app/posts/delete.island.tsx:2');
});

unitTest('window., self. and globalThis. are the same rule', () => {
  expect(nativeConfirms(file("window.confirm('Delete?');"))).toHaveLength(1);
  expect(nativeConfirms(file("self.confirm('Delete?');"))).toHaveLength(1);
  expect(nativeConfirms(file("globalThis.confirm('Delete?');"))).toHaveLength(1);
});

unitTest('a why: on the line or the line above admits it', () => {
  expect(nativeConfirms(file("confirm('Leave?'); // why: an unload prompt"))).toEqual([]);
  expect(nativeConfirms(file("// why: a dev-only reset\\nconfirm('Reset?');"))).toEqual([]);
});

unitTest('a comment, a string, a method and a definition are not calls', () => {
  expect(nativeConfirms(file("// confirm('Delete?');"))).toEqual([]);
  expect(nativeConfirms(file("const s = 'confirm(x)';"))).toEqual([]);
  expect(nativeConfirms(file('dialog.confirm(input);'))).toEqual([]);
  expect(nativeConfirms(file('function confirm(input) { return input; }'))).toEqual([]);
});

unitTest('a confirm the file binds itself is its own; window.confirm( never is', () => {
  expect(nativeConfirms(file('const confirm = async () => {};\\nvoid confirm();'))).toEqual([]);
  expect(nativeConfirms(file('const ask = (confirm) => confirm();'))).toEqual([]);
  expect(nativeConfirms(file("import { confirm } from './x';\\nconfirm('Delete?');"))).toEqual([]);
  expect(nativeConfirms(file("let confirm;\\nwindow.confirm('Delete?');"))).toHaveLength(1);
  expect(nativeConfirms(file("const { confirm: ask } = deps;\\nconfirm('x');"))).toHaveLength(1);
});

unitTest('islands and apps/web are read; tests and other packages are not', () => {
  expect(readsFile('apps/web/app/posts/page.tsx')).toBe(true);
  expect(readsFile('packages/ui/src/delete.island.tsx')).toBe(true);
  expect(readsFile('apps/web/app/posts/page.test.ts')).toBe(false);
  expect(readsFile('packages/domain/src/rules.ts')).toBe(false);
});
`;

/** `guards/native-confirm.ts` and its test. No index, no registry — the directory registers it. */
export const nativeConfirmGuardFiles = (): readonly GeneratedFile[] => [
  { path: `guards/${NAME}.ts`, contents: source() },
  { path: `guards/${NAME}.test.ts`, contents: test() },
];
