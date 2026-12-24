// Add Solid 2's owner and untrack helpers to each island's runtime registration and import.
// Keyed roots must use the component owner, and development builds require explicit untracked
// reads. Report registrations that do not use shorthand names so the app can update them safely.

import { maskLiterals } from '@ultimat3/core';
import type { Codemod, CodemodApp, CodemodResult } from './codemod';
import { mergeResults } from './engine-edits';
import { visitSolidSource } from './solid-2-source';

const NOTHING: CodemodResult = { changed: [], skipped: [] };
const ADDED = ['getOwner', 'runWithOwner', 'untrack'] as const;
const WIDTH = 100;
/** Every registration, a statement of its own or not: one `CALL` does not read is listed. */
const START = /(?<!\bfunction\s+)\bsetSolidRuntime\s*\(/g;
const CALL = /^([ \t]*)setSolidRuntime\s*\(\s*\{([^{}]*)\}\s*\)([ \t]*;)?/gm;
const SOLID = /^import\s*\{([^}]*)\}\s*from\s*(['"])solid-js\2([ \t]*;)?/gm;
const NAME = /^[A-Za-z_$][\w$]*$/;

const namesOf = (list: string): string[] =>
  list
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name !== '');

const byName = (a: string, b: string): number => a.toLowerCase().localeCompare(b.toLowerCase());

/** `names` laid out as `{ a, b }` on one line when it fits and the original did, else one a line. */
function braces(
  names: readonly string[],
  indent: string,
  head: string,
  tail: string,
  wasMultiline: boolean,
): string {
  const flat = `${indent}${head}{ ${names.join(', ')} }${tail}`;
  if (!wasMultiline && flat.length <= WIDTH) return flat;
  const inner = names.map((name) => `${indent}  ${name},`).join('\n');
  return `${indent}${head}{\n${inner}\n${indent}}${tail}`;
}

async function migrate(app: CodemodApp, path: string): Promise<CodemodResult> {
  const source = await app.read(path);
  if (source === undefined) return NOTHING;
  const masked = maskLiterals(source);
  const calls = [...source.matchAll(CALL)].filter((match) =>
    masked.slice(match.index, match.index + match[0].length).includes('setSolidRuntime'),
  );
  const starts = [...masked.matchAll(START)];
  if (starts.length === 0) return NOTHING;
  const skip = (reason: string): CodemodResult => ({ changed: [], skipped: [{ path, reason }] });
  const fix =
    'add getOwner, runWithOwner and untrack to each setSolidRuntime({ … }) call and its solid-js imports';
  if (
    starts.length !== calls.length ||
    calls.some(([, , list = '']) => !namesOf(list).every((name) => NAME.test(name)))
  ) {
    return skip(`setSolidRuntime needs a shorthand object literal; ${fix}`);
  }
  if (calls.every(([, , list = '']) => ADDED.every((name) => namesOf(list).includes(name))))
    return NOTHING;

  const declarations = [...source.matchAll(SOLID)].filter((match) =>
    masked.startsWith('import', match.index),
  );
  const imported = declarations[0];
  if (imported === undefined)
    return skip(`no named solid-js import sits beside setSolidRuntime; ${fix}`);
  const [importLine, importList = '', quote = "'", terminator = ''] = imported;
  const inScope = declarations.flatMap(([, list = '']) => namesOf(list));
  const missingImports = ADDED.filter((name) => !inScope.includes(name));
  if (missingImports.some((name) => inScope.some((entry) => entry.split(/\s+/).at(-1) === name))) {
    return skip(`a Solid 2 helper name is already bound by a type or alias; ${fix}`);
  }
  const moduleBindings = new Map<string, unknown>();
  let collision: string | undefined;
  const parsed = await visitSolidSource(source, path, ({ node, scope }) => {
    if (node.type === 'Program') {
      for (const name of ADDED) moduleBindings.set(name, scope.getBinding(name));
      collision = missingImports.find((name) => moduleBindings.get(name) !== undefined);
    } else if (node.type === 'CallExpression' && node.callee?.name === 'setSolidRuntime') {
      collision ??= ADDED.find((name) => scope.getBinding(name) !== moduleBindings.get(name));
    }
  });
  if (!parsed) return skip(`Solid runtime registration could not be parsed; ${fix}`);
  if (collision !== undefined) {
    return skip(`the Solid 2 helper name ${collision} is already bound; ${fix}`);
  }

  const edits = calls.flatMap(({ index, 0: whole, 1: indent = '', 2: list = '', 3: end = '' }) => {
    const names = namesOf(list);
    const missing = ADDED.filter((name) => !names.includes(name));
    return missing.length === 0
      ? []
      : [
          {
            at: index,
            length: whole.length,
            text: braces(
              [...names, ...missing],
              indent,
              'setSolidRuntime(',
              `)${end}`,
              list.includes('\n'),
            ),
          },
        ];
  });
  if (missingImports.length > 0) {
    const importNames = namesOf(importList);
    // Preserve the import's order unless it was already sorted, as x new writes it.
    const imports = [...importNames, ...missingImports];
    if (importNames.every((name, at) => at === 0 || byName(importNames[at - 1] ?? '', name) <= 0)) {
      imports.sort(byName);
    }
    const import2 = braces(
      imports,
      '',
      'import ',
      ` from ${quote}solid-js${quote}${terminator}`,
      importList.includes('\n'),
    );
    edits.push({ at: imported.index, length: importLine.length, text: import2 });
  }
  let next = source;
  for (const { at, length, text } of edits.sort((a, b) => b.at - a.at)) {
    next = next.slice(0, at) + text + next.slice(at + length);
  }
  await app.write(path, next);
  return { changed: [path], skipped: [] };
}

export const codemod: Codemod = {
  id: 'solid-2-runtime-owner',
  since: '32.0.0',
  summary:
    'every setSolidRuntime({ … }) registers getOwner, runWithOwner and untrack: the ten Solid 2 functions',
  async run(app) {
    const results: CodemodResult[] = [];
    for (const path of await app.glob('{apps,packages}/**/*.{ts,tsx}')) {
      if (!path.includes('/node_modules/')) results.push(await migrate(app, path));
    }
    return mergeResults(results);
  },
};
