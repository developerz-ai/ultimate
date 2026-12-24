// What a group's wrapper re-exports of Solid is what its modules import, no more: a name too many is
// bytes in every vendor, a name too few is a build that fails. And the vendor such a group is linked
// to holds those names alone, on a real build.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
// why: Bun ships no recursive delete; `rm(…, { force: true })` removes a root that may not exist.
import { rm } from 'node:fs/promises';
// why: Bun exposes no path API — nothing native joins a directory to a file.
import { join } from 'node:path';
import { buildIslands } from './island-bundle';
import { importedNames, namesIn } from './island-contain-names';
import { clearIslandChunkCache } from './island-identity';
import { isVendorChunk } from './island-vendor';
import { processRoot } from './process-root-fixture';

const ROOT = processRoot(join(import.meta.dir, '..', '.island-fixture', 'contain-names'));
const LINKS = 12;
const file = (path: string): string => join(ROOT, path);

const ISLAND = (name: string): string => `
import type { Accessor } from 'solid-js';
import { createSignal as signal } from 'solid-js';
import { render } from '@solidjs/web';
import { twice } from './far/0';
// Never \`import * as solid from 'solid-js'\`: a comment names nothing.
export function mount(el: HTMLElement) {
  const [count, setCount] = signal(0);
  const shown: Accessor<number> = count;
  return render(() => <button onClick={() => setCount(count() + 1)}>${name} {twice(shown)()}</button>, el);
}
`;

beforeAll(async () => {
  clearIslandChunkCache();
  await rm(ROOT, { recursive: true, force: true });
  await Bun.write(file('package.json'), JSON.stringify({ name: 'contain-names-fixture' }));
  await Bun.write(file('apps/web/app/post/one.island.tsx'), ISLAND('one'));
  await Bun.write(file('apps/web/app/post/two.island.tsx'), ISLAND('two'));
  // Each link is found once the one before it is compiled, so what the last one imports of Solid is
  // known long after the first island asked for the wrapper.
  const far = (link: number) => file(`apps/web/app/post/far/${String(link)}.tsx`);
  for (let link = 0; link < LINKS; link += 1) {
    await Bun.write(far(link), `export { twice } from './${String(link + 1)}';\n`);
  }
  await Bun.write(
    far(LINKS),
    "import { createMemo } from 'solid-js';\nexport const twice = (read: () => number) => createMemo(() => read() * 2);\n",
  );
  await Bun.write(
    file('apps/web/app/post/page.tsx'),
    "island({ src: './one.island.tsx' });\nisland({ src: './two.island.tsx' });\n",
  );
});

afterAll(async () => {
  clearIslandChunkCache();
  await rm(ROOT, { recursive: true, force: true });
});

describe('the names a module takes from Solid', () => {
  test.each([
    ['an import list, by the exported name', "import { For, createSignal as s } from 'solid-js';"],
    ['a re-export list', 'export { For, createSignal as s } from "solid-js";'],
    ['two lists', 'import{For}from"solid-js";import{createSignal}from"solid-js";'],
    [
      'a list beside a bare import',
      "import 'solid-js'; import { For, createSignal } from 'solid-js'",
    ],
  ])('%s', (_form, code) => {
    expect(namesIn(code, 'solid-js')).toEqual(new Set(['For', 'createSignal']));
  });

  test.each([
    ['a namespace', "import * as solid from 'solid-js';"],
    ['a star re-export', "export * from 'solid-js';"],
    ['a dynamic import', "import { For } from 'solid-js'; const all = await import('solid-js');"],
    ['a require', "const { For } = require('solid-js');"],
    ['a default beside a list', "import solid, { For } from 'solid-js';"],
  ])('%s takes all of it', (_form, code) => {
    expect(namesIn(code, 'solid-js')).toBe('all');
  });

  test('another package and a subpath are not it', () => {
    const code = "import { render } from '@solidjs/web'; import { x } from 'solid-js/internal';";
    expect(namesIn(code, 'solid-js')).toEqual(new Set());
  });

  test('a .tsx file is read as compiled: no type, no comment, and the names JSX adds', async () => {
    const files = [file('apps/web/app/post/one.island.tsx')];
    expect(await importedNames(files, 'solid-js')).toEqual(new Set(['createSignal']));
    expect(await importedNames(files, '@solidjs/web')).toEqual(
      new Set(['delegateEvents', 'insert', 'render', 'template']),
    );
  });
});

/** The names the vendor of `ROOT`'s one group answers: `return{name,name:local,…}` ends it. */
async function vendorNames(root: string): Promise<readonly string[]> {
  const bundle = await buildIslands(root, { reuse: false, vendorSolid: true });
  const vendor = bundle.shared.find((one) => isVendorChunk(one.url))?.code ?? '';
  return (/return\{([^{}]*)\}\}\)\(\);\s*$/.exec(vendor)?.[1] ?? '')
    .split(',')
    .map((one) => one.split(':')[0] ?? '')
    .sort();
}

test('a group that renders puts in the vendor what its islands use, not all of Solid', async () => {
  expect(await vendorNames(ROOT)).toEqual([
    'createErrorBoundary',
    'createMemo',
    'createSignal',
    'delegateEvents',
    'insert',
    'render',
    'template',
    'untrack',
  ]);
}, 60_000);

// The boundary code is 6.7 kB. A group that renders has it for its island roots; one that writes its
// own DOM from an effect would pay all of it for the root it makes.
test('a group that renders nothing through Solid is given no error boundary', async () => {
  const root = file('bare');
  await Bun.write(join(root, 'package.json'), JSON.stringify({ name: 'contain-bare-fixture' }));
  for (const name of ['one', 'two']) {
    await Bun.write(
      join(root, `apps/web/app/post/${name}.island.tsx`),
      `import { createEffect, createRoot, createSignal } from 'solid-js';
export function mount(el: HTMLElement) {
  const [count] = createSignal(0);
  return createRoot((stop) => {
    createEffect(() => count(), (now) => { el.textContent = '${name}' + now; });
    return stop;
  });
}
`,
    );
  }
  await Bun.write(
    join(root, 'apps/web/app/post/page.tsx'),
    "island({ src: './one.island.tsx' });\nisland({ src: './two.island.tsx' });\n",
  );
  expect(await vendorNames(root)).toEqual([
    'createEffect',
    'createRoot',
    'createSignal',
    'getOwner',
  ]);
}, 60_000);
