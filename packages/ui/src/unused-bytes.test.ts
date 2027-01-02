// What a page is sent for a part of this package it does not use: nothing. Read from the artifact, as an
// app's island build makes it, since only the bundler says what it could not leave out.

import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises'; // why: Bun has no mkdtemp and no recursive remove.
import { tmpdir } from 'node:os'; // why: Bun exposes no tmpdir().
import { join } from 'node:path'; // why: Bun ships no path-join primitive.
import { rankOptions } from './components/rank-options';

const dir = await mkdtemp(join(tmpdir(), 'ui-unused-'));
afterAll(() => rm(dir, { recursive: true, force: true }));

/** `names` of a module of this package, bundled for a browser and kept by nothing but their own use. */
async function bundled(module: string, names: string): Promise<string> {
  const from = Bun.fileURLToPath(new URL(module, import.meta.url));
  const entry = join(dir, `${names}.ts`);
  await Bun.write(
    entry,
    `import { ${names} } from ${JSON.stringify(from)};\nconsole.log(${names});\n`,
  );
  const built = await Bun.build({
    entrypoints: [entry],
    target: 'browser',
    format: 'esm',
    minify: true,
  });
  return (await built.outputs[0]?.text()) ?? expect.unreachable('no output');
}

describe('a browser bundle', () => {
  test('of a palette’s filter holds no check of a limit nobody set', async () => {
    const filter = await bundled('./components/command-palette-view.ts', 'filterItems');
    expect(filter).toContain('normalize("NFD")');
    expect(filter).not.toContain('X_');
    // What a caller may set is still held to a whole number.
    expect(await bundled('./components/rank-options.ts', 'rankOptions')).toContain('X_');
    expect(() => rankOptions([], '', 1.5)).toThrow(/rankOptions.*1\.5/);
  });

  test('of an id holds no list of what can take the focus', async () => {
    expect(await bundled('./a11y.ts', 'useId')).not.toContain('contenteditable');
    expect(await bundled('./a11y.ts', 'FOCUSABLE_SELECTOR')).toContain('contenteditable');
  });
});
