// major 32: `setSolidRuntime` takes ten functions. Solid 2 disposes a root with the computation it
// was made in, so `@ultimat3/ui` builds a keyed row under the component's owner (`getOwner`,
// `runWithOwner`), and its development build warns on a read made outside tracking unless it is
// marked (`untrack`): the three join the registration and the `solid-js` import beside it, in every
// island of the app. A registration it cannot read as shorthand names is reported, never guessed.

import type { Codemod, CodemodApp, CodemodResult } from './codemod';
import { mergeResults } from './engine-edits';

const NOTHING: CodemodResult = { changed: [], skipped: [] };
const ADDED = ['getOwner', 'runWithOwner', 'untrack'] as const;
const WIDTH = 100;
/** `setSolidRuntime({ … })` — shorthand names only, which is how `x new` and the docs write it. */
const CALL = /^([ \t]*)setSolidRuntime\(\{([^{}]*)\}\);/m;
const SOLID = /^import \{([^}]*)\} from (['"])solid-js\2;/m;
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
  const call = CALL.exec(source);
  if (call === null) return NOTHING;
  const [whole, indent = '', list = ''] = call;
  const names = namesOf(list);
  if (ADDED.every((name) => names.includes(name))) return NOTHING;
  const skip = (reason: string): CodemodResult => ({ changed: [], skipped: [{ path, reason }] });
  const fix = `add getOwner, runWithOwner and untrack to the setSolidRuntime({ … }) call and to its solid-js import`;
  if (!names.every((name) => NAME.test(name))) {
    return skip(`setSolidRuntime is given renamed or computed functions; ${fix}`);
  }
  const imported = SOLID.exec(source);
  if (imported === null)
    return skip(`no named solid-js import sits beside setSolidRuntime; ${fix}`);
  const [importLine, importList = '', quote = "'"] = imported;
  const importNames = namesOf(importList);
  const missing = ADDED.filter((name) => !names.includes(name));
  const call2 = braces(
    [...names, ...missing],
    indent,
    'setSolidRuntime(',
    ');',
    list.includes('\n'),
  );
  // The import is kept sorted when it was sorted, as `x new` writes it; otherwise appended to.
  const imports = [...importNames, ...ADDED.filter((name) => !importNames.includes(name))];
  const sorted = importNames.every(
    (name, at) => at === 0 || byName(importNames[at - 1] ?? '', name) <= 0,
  );
  if (sorted) imports.sort(byName);
  const import2 = braces(
    imports,
    '',
    'import ',
    ` from ${quote}solid-js${quote};`,
    importList.includes('\n'),
  );
  const next = source.replace(importLine, () => import2).replace(whole, () => call2);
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
