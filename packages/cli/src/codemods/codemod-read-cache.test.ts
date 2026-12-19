// One codemod pass reads each file once however many times it asks, and never answers from a
// file it removed or wrote since: the cache follows the pass's own edits.

import { describe, expect, test } from 'bun:test';
import { memoryCodemodApp } from './codemod';
import { readCache } from './codemod-read-cache';

describe('unit · codemod readCache', () => {
  test('a read and a glob asked twice hit the app once; an edit is seen at once', async () => {
    const app = memoryCodemodApp({ 'a.ts': 'a', 'b.ts': 'b' });
    let reads = 0;
    let globs = 0;
    const counted = {
      ...app,
      read: (path: string) => {
        reads += 1;
        return app.read(path);
      },
      glob: (pattern: string) => {
        globs += 1;
        return app.glob(pattern);
      },
    };
    const cached = readCache(counted);
    expect([await cached.read('a.ts'), await cached.read('a.ts')]).toEqual(['a', 'a']);
    expect(await cached.glob('*.ts')).toEqual(['a.ts', 'b.ts']);
    expect(await cached.glob('*.ts')).toEqual(['a.ts', 'b.ts']);
    expect([reads, globs]).toEqual([1, 1]);
    await cached.remove('a.ts');
    expect(await cached.read('a.ts')).toBeUndefined();
    expect(await cached.glob('*.ts')).toEqual(['b.ts']);
    await cached.write('c.ts', 'c');
    expect(await cached.read('c.ts')).toBe('c');
    expect(await cached.glob('*.ts')).toEqual(['b.ts', 'c.ts']);
    expect(app.files).toEqual({ 'b.ts': 'b', 'c.ts': 'c' });
  });
});
