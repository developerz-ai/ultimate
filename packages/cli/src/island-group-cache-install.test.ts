// An island's cached bundle across an install. The key names what the lockfile says SHOULD be
// installed, and a build can run before the install that applies it (`git pull`, `x dev`, then
// `bun install`): the old package's bytes were filed under the new lockfile and served ever after.
// Against real builds, one process each: a runtime keeps what it resolved.

import { afterEach, beforeEach, expect, test } from 'bun:test';
// why: Bun ships no symlink, no recursive remove, no directory listing and no way to set an mtime.
import { lutimes, readdir, rm, symlink } from 'node:fs/promises';
// why: Bun exposes no path API — nothing native joins a directory to a file.
import { join } from 'node:path';
import { processRoot } from './process-root-fixture';

const ROOT = processRoot(join(import.meta.dir, '..', '.island-fixture', 'group-cache-install'));
const ISLAND = 'apps/web/site/chart/chart.island.tsx';
const SHEET = 'apps/web/site/chart/chart.module.scss';
const write = (path: string, text: string): Promise<number> => Bun.write(join(ROOT, path), text);
const stored = (name: string, version: string): string =>
  `node_modules/.bun/${name}@${version}/node_modules/${name}`;

async function release(version: string): Promise<void> {
  const chart = stored('chart', version);
  const exported = { '.': './index.js', './theme': './_theme.scss' };
  const manifest = { name: 'chart', version, exports: exported };
  await write(`${chart}/package.json`, JSON.stringify(manifest));
  await write(
    `${chart}/index.js`,
    "import { scale } from 'scale';\nexport const draw = () => scale;\n",
  );
  await write(`${chart}/_theme.scss`, `$ink: ${version === '1.0.0' ? 'red' : 'blue'};\n`);
  const scale = stored('scale', version);
  await write(
    `${scale}/package.json`,
    JSON.stringify({ name: 'scale', version, main: 'index.js' }),
  );
  await write(`${scale}/index.js`, `export const scale = 'scale-${version}';\n`);
}

const link = async (target: string, path: string): Promise<void> => {
  await rm(join(ROOT, path), { force: true, recursive: true });
  await symlink(join(ROOT, target), join(ROOT, path), 'dir');
};
const lock = (text: string): Promise<number> => write('bun.lock', text);

interface Built {
  readonly code: string;
  readonly css: string;
}

async function build(): Promise<Built> {
  const source = `
    const { buildIslands } = await import(${JSON.stringify(join(import.meta.dir, 'island-bundle.ts'))});
    const { stylesFor } = await import('@ultimat3/render/server');
    const { chunks } = await buildIslands(${JSON.stringify(ROOT)}, { persists: async () => false });
    console.log(JSON.stringify({ code: chunks[0].code, css: stylesFor('site') }));`;
  const child = Bun.spawn([process.execPath, '-e', source], {
    cwd: join(import.meta.dir, '..'),
    stderr: 'inherit',
  });
  return JSON.parse((await new Response(child.stdout).text()).trim().split('\n').at(-1) ?? '');
}

/** An mtime this close to the build reads as raced, and a raced build is never cached. */
const settled = async (): Promise<void> => {
  const past = new Date(performance.timeOrigin - 3_600_000);
  const names = await readdir(ROOT, { recursive: true });
  for (const name of ['.', ...names]) await lutimes(join(ROOT, name), past, past);
};

beforeEach(async () => {
  await rm(ROOT, { recursive: true, force: true });
  await write('package.json', JSON.stringify({ name: 'install-fixture' }));
  await release('1.0.0');
  await release('2.0.0');
  await write(SHEET, "@use 'chart/theme' as chart;\n.ink { color: chart.$ink; }\n");
  await write(
    ISLAND,
    `import { draw } from 'chart';
import styles from './chart.module.scss';
export function mount(el: { className: string; textContent: string }): void {
  el.className = styles['ink'] ?? ''; el.textContent = draw();
}
`,
  );
  await link(stored('chart', '1.0.0'), 'node_modules/chart');
  for (const version of ['1.0.0', '2.0.0']) {
    await link(stored('scale', '1.0.0'), `node_modules/.bun/chart@${version}/node_modules/scale`);
  }
  await lock('chart@1.0.0\n');
});
afterEach(() => rm(ROOT, { recursive: true, force: true }));

test('a package installed after a build under its lockfile is built again', async () => {
  await lock('chart@2.0.0\n');
  await settled();
  expect((await build()).code).toContain('scale-1.0.0');
  // `bun install` now applies the lockfile: the links move, and the version before stays on disk.
  await link(stored('scale', '2.0.0'), 'node_modules/.bun/chart@2.0.0/node_modules/scale');
  await link(stored('chart', '2.0.0'), 'node_modules/chart');
  const after = await build();
  expect(after.code).toContain('scale-2.0.0');
  // The class the island writes is the one the stylesheet declares, of the version installed.
  const ink = /ink_[0-9a-z]+/.exec(after.css)?.[0] ?? 'no class';
  expect([after.code.includes(ink), after.css.includes('color:blue')]).toEqual([true, true]);
}, 60_000);

test("a package's own dependency that moved is built again, the package itself unchanged", async () => {
  await settled();
  expect((await build()).code).toContain('scale-1.0.0');
  await link(stored('scale', '2.0.0'), 'node_modules/.bun/chart@1.0.0/node_modules/scale');
  expect((await build()).code).toContain('scale-2.0.0');
}, 60_000);

test('a stylesheet whose package moved is built again, though the island imports none of it', async () => {
  await write(
    ISLAND,
    `import styles from './chart.module.scss';
export function mount(el: { className: string }): void { el.className = styles['ink'] ?? ''; }
`,
  );
  await settled();
  await build();
  await link(stored('chart', '2.0.0'), 'node_modules/chart');
  const { code, css } = await build();
  const ink = /ink_[0-9a-z]+/.exec(css)?.[0] ?? 'no class';
  expect([css.includes('color:blue'), code.includes(ink)]).toEqual([true, true]);
}, 60_000);

// The app's own `node_modules` holds no `colors`: only the theme that `@use`s it can be asked for it.
test("a package only another package's stylesheet uses is built again once it moved", async () => {
  for (const [version, ink] of [
    ['1.0.0', 'teal'],
    ['2.0.0', 'navy'],
  ] as const) {
    const colors = stored('colors', version);
    const manifest = { name: 'colors', version, exports: { './ink': './_ink.scss' } };
    await write(`${colors}/package.json`, JSON.stringify(manifest));
    await write(`${colors}/_ink.scss`, `$ink: ${ink};\n`);
  }
  const theme = `${stored('chart', '1.0.0')}/_theme.scss`;
  await write(theme, "@use 'colors/ink' as colors;\n$ink: colors.$ink;\n");
  const colorsOf = 'node_modules/.bun/chart@1.0.0/node_modules/colors';
  await link(stored('colors', '1.0.0'), colorsOf);
  await settled();
  expect((await build()).css).toContain('color:teal');
  await link(stored('colors', '2.0.0'), colorsOf);
  // The sheet is compiled again on a hit too: what an old entry keeps is the class the island writes.
  const { code, css } = await build();
  const ink = /ink_[0-9a-z]+/.exec(css)?.[0] ?? 'no class';
  expect([css.includes('color:navy'), code.includes(ink)]).toEqual([true, true]);
}, 60_000);

test('a package replaced in place, as a hoisted install does, is built again', async () => {
  await settled();
  expect((await build()).code).toContain('scale-1.0.0');
  const scale = stored('scale', '1.0.0');
  await write(
    `${scale}/package.json`,
    JSON.stringify({ name: 'scale', version: '1.1.0', main: 'index.js' }),
  );
  await write(`${scale}/index.js`, "export const scale = 'scale-1.1.0';\n");
  expect((await build()).code).toContain('scale-1.1.0');
}, 60_000);

// Which version was bundled is anyone's guess, so nothing may be filed under the one found after.
test('a package that moved as the build ran is built and not kept', async () => {
  await settled();
  await link(stored('chart', '1.0.0'), 'node_modules/chart');
  expect((await build()).code).toContain('scale-1.0.0');
  expect([...new Bun.Glob('.x/cache/islands/*.json').scanSync({ cwd: ROOT, dot: true })]).toEqual(
    [],
  );
}, 60_000);

test('the same install is a hit', async () => {
  await settled();
  await build();
  const [entry = ''] = [
    ...new Bun.Glob('.x/cache/islands/*.json').scanSync({ cwd: ROOT, dot: true }),
  ];
  const before = Bun.file(join(ROOT, entry)).lastModified;
  const text = await Bun.file(join(ROOT, entry)).text();
  await build();
  // Touched, not rewritten: a hit marks the entry read and never builds.
  expect(await Bun.file(join(ROOT, entry)).text()).toBe(text);
  expect(Bun.file(join(ROOT, entry)).lastModified).toBeGreaterThan(before);
}, 60_000);
