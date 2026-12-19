// The filename says where a module runs: `role-*` and `runtime-*` are booted by `serve.ts` in
// production, `dev-*` by `x dev` alone. Derived from the import graph rather than listed, so a
// production module named `dev-*` — or a dev-only one named `runtime-*` — is a failing test.

import { describe, expect, test } from 'bun:test';
// why: Bun ships no path API; `join` reaches each module from this directory.
import { join } from 'node:path';

const DIR = import.meta.dir;
const isSource = (file: string): boolean => /\.tsx?$/.test(file) && !file.includes('.test.');

/** A `./` specifier as the file it names: extensionless, or already carrying its own. */
const resolveLocal = (path: string, all: ReadonlySet<string>): string | undefined => {
  const base = path.slice(2);
  return [base, `${base}.ts`, `${base}.tsx`].find((candidate) => all.has(candidate));
};

const loaderOf = (file: string): 'ts' | 'tsx' => (file.endsWith('x') ? 'tsx' : 'ts');

/** Every module `serve*.ts` reaches through STATIC value imports — what a container evaluates. */
async function productionClosure(all: ReadonlySet<string>): Promise<ReadonlySet<string>> {
  const seen = new Set<string>();
  const stack = [...all].filter((file) => file.startsWith('serve'));
  while (stack.length > 0) {
    const file = stack.pop() ?? '';
    if (seen.has(file)) continue;
    seen.add(file);
    const imports = new Bun.Transpiler({ loader: loaderOf(file) }).scanImports(
      await Bun.file(join(DIR, file)).text(),
    );
    for (const entry of imports) {
      if (entry.kind !== 'import-statement' || !entry.path.startsWith('./')) continue;
      const found = resolveLocal(entry.path, all);
      if (found !== undefined) stack.push(found);
    }
  }
  return seen;
}

/**
 * The modules one production module names without evaluating them at boot: a types-only one
 * (`import type`, erased from the value graph) and one loaded LAZILY (`await import(...)`). Both
 * read with comments masked, so a commented-out `from './runtime-foo'` is no dependency.
 */
function namedOffGraph(file: string, source: string, all: ReadonlySet<string>): Set<string> {
  const named = new Set<string>();
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  for (const match of code.matchAll(/\b(?:import|export)\s+type\b[^;]*?from\s+'(\.\/[\w.-]+)'/g)) {
    const found = resolveLocal(match[1] ?? '', all);
    if (found !== undefined) named.add(found);
  }
  for (const entry of new Bun.Transpiler({ loader: loaderOf(file) }).scanImports(source)) {
    if (entry.kind !== 'dynamic-import' || !entry.path.startsWith('./')) continue;
    const found = resolveLocal(entry.path, all);
    if (found !== undefined) named.add(found);
  }
  return named;
}

describe('unit · a module name says where it runs', () => {
  test('production reaches no dev-* module, and every role-* / runtime-* module is production', async () => {
    const all = new Set<string>();
    for await (const file of new Bun.Glob('*.{ts,tsx}').scan({ cwd: DIR })) {
      if (isSource(file)) all.add(file);
    }
    const production = await productionClosure(all);
    expect([...production].filter((file) => file.startsWith('dev-')).sort()).toEqual([]);
    const offGraph = new Set<string>();
    for (const file of production) {
      const source = await Bun.file(join(DIR, file)).text();
      for (const named of namedOffGraph(file, source, all)) offGraph.add(named);
    }
    const stray = [...all]
      .filter((file) => /^(role|runtime)-/.test(file) && !file.includes('fixture'))
      .filter((file) => !production.has(file) && !offGraph.has(file))
      .sort();
    expect(stray).toEqual([]);
  });

  test('a type import and a lazy .tsx import count; a commented-out import does not', () => {
    const all = new Set(['runtime-a.ts', 'runtime-b.ts', 'runtime-panel.tsx', 'runtime-c.ts']);
    const source = [
      "import type { A } from './runtime-a';",
      "// import { b } from './runtime-b';",
      "/* export type { C } from './runtime-c'; */",
      "export const load = () => import('./runtime-panel.tsx');",
    ].join('\n');
    expect([...namedOffGraph('serve.ts', source, all)].sort()).toEqual([
      'runtime-a.ts',
      'runtime-panel.tsx',
    ]);
  });
});
