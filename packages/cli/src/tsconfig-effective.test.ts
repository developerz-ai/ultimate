// The preflight's config reader: `extends` folded once per config per run, a diamond answered from
// the memo, a cycle cut on the active path, and `${configDir}` placed per extending project.

import { describe, expect, test } from 'bun:test';
import { createTsconfigReader } from './tsconfig-effective';

/** An in-memory tree, every read counted: the memo is what this file is about. */
function tree(configs: Readonly<Record<string, Record<string, unknown>>>) {
  const reads: string[] = [];
  const read = async (path: string): Promise<Record<string, unknown>> => {
    reads.push(path);
    return configs[path] ?? {};
  };
  return { reads, effectiveOf: createTsconfigReader(read) };
}

describe('unit · createTsconfigReader', () => {
  test('a base two layers and two projects share is read once', async () => {
    const { reads, effectiveOf } = tree({
      '/r/base.json': { compilerOptions: { outDir: 'out' } },
      '/r/left.json': { extends: './base.json' },
      '/r/right.json': { extends: './base.json', compilerOptions: { rootDir: 'src' } },
      '/r/a/tsconfig.json': { extends: ['../left.json', '../right.json'] },
      '/r/b/tsconfig.json': { extends: '../right.json' },
    });
    const a = await effectiveOf('/r/a/tsconfig.json');
    const b = await effectiveOf('/r/b/tsconfig.json');
    expect(a.options).toEqual({ outDir: '/r/out', rootDir: '/r/src' });
    expect(b.options).toEqual({ outDir: '/r/out', rootDir: '/r/src' });
    expect(reads.filter((path) => path === '/r/base.json')).toHaveLength(1);
    expect(reads.filter((path) => path === '/r/right.json')).toHaveLength(1);
  });

  test('a cycle ends on the active path and keeps what each config set', async () => {
    const { reads, effectiveOf } = tree({
      '/r/x.json': { extends: './y.json', compilerOptions: { outDir: 'x' } },
      '/r/y.json': { extends: './x.json', compilerOptions: { rootDir: 'y' } },
    });
    expect((await effectiveOf('/r/x.json')).options).toEqual({ outDir: '/r/x', rootDir: '/r/y' });
    expect(reads).toEqual(['/r/x.json', '/r/y.json']);
  });

  test('the configDir placeholder is the extending project, and lists come from the nearest setter', async () => {
    const { effectiveOf } = tree({
      // biome-ignore lint/suspicious/noTemplateCurlyInString: tsc's literal placeholder text
      '/r/base.json': { compilerOptions: { outDir: '${configDir}/dist' }, include: ['src'] },
      '/r/a/tsconfig.json': { extends: '../base.json' },
      '/r/b/tsconfig.json': { extends: '../base.json', include: ['lib'], exclude: ['lib/x.ts'] },
    });
    const a = await effectiveOf('/r/a/tsconfig.json');
    const b = await effectiveOf('/r/b/tsconfig.json');
    expect(a.options.outDir).toBe('/r/a/dist');
    expect(b.options.outDir).toBe('/r/b/dist');
    expect(a.membership).toEqual({ files: undefined, include: ['/r/src'], exclude: undefined });
    expect(b.membership).toEqual({
      files: undefined,
      include: ['/r/b/lib'],
      exclude: ['/r/b/lib/x.ts'],
    });
  });
});
