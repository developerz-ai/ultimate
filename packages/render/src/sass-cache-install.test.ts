// The Sass cache across an upgrade. An isolated install links a package to
// `node_modules/.bun/<name>@<version>/` and leaves the version before it on disk, so every file the
// old compile read still hashes the same: an app kept the old `@ultimat3/ui` CSS after each bump.

import { afterEach, beforeEach, expect, test } from 'bun:test';
// why: Bun has no mkdtemp, no recursive remove, no mkdir and no symlink.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
// why: Bun has no API naming the system temporary directory.
import { tmpdir } from 'node:os';
// why: Bun has no path-joining API.
import { dirname, join } from 'node:path';

let root = '';

const write = (path: string, text: string): void => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
};

/** What `bun install` does to an app that moves to `version`: a link moved, nothing deleted. */
const install = (version: string): void => {
  const link = join(root, 'node_modules', 'ds');
  rmSync(link, { force: true });
  symlinkSync(join(root, 'node_modules', '.bun', `ds@${version}`, 'node_modules', 'ds'), link);
};

const release = (version: string, colour: string): void => {
  const dir = `node_modules/.bun/ds@${version}/node_modules/ds`;
  const exported = { './tokens': './scss/_index.scss' };
  write(`${dir}/package.json`, JSON.stringify({ name: 'ds', version, exports: exported }));
  write(`${dir}/scss/_index.scss`, "@forward 'colour';\n");
  write(`${dir}/scss/_colour.scss`, `$brand: ${colour};\n`);
};

const SHEET = 'apps/web/page.module.scss';

/** Two to four processes a test, each compiling Sass from cold: seconds on a runner that is busy. */
const PROCESSES_MS = 30_000;

/** One process, as every build and every `x dev` is: the runtime keeps what it resolved. */
async function build(): Promise<{ readonly css: string; readonly compiled: number }> {
  const source = `
    const { compileStylesheet } = await import(${JSON.stringify(join(import.meta.dir, 'css-modules.ts'))});
    const { sassCompilations, setSassCacheDir } = await import(${JSON.stringify(join(import.meta.dir, 'sass-cache.ts'))});
    setSassCacheDir(${JSON.stringify(join(root, 'cache'))});
    const file = ${JSON.stringify(join(root, SHEET))};
    const { css } = compileStylesheet(file, await Bun.file(file).text());
    console.log(JSON.stringify({ css, compiled: sassCompilations() }));`;
  const child = Bun.spawn([process.execPath, '-e', source], { cwd: root, stderr: 'inherit' });
  return JSON.parse(await new Response(child.stdout).text());
}

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'x-sass-install-')));
  release('1.0.0', 'red');
  release('2.0.0', 'blue');
  write(SHEET, "@use 'ds/tokens' as ds;\n.a { color: ds.$brand; }\n");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

test(
  'an upgrade that keeps the old version on disk recompiles against the new one',
  async () => {
    install('1.0.0');
    const first = await build();
    expect([first.css.includes('color:red'), first.compiled]).toEqual([true, 1]);
    // The same install is a hit: the cache still does its job.
    expect((await build()).compiled).toBe(0);
    install('2.0.0');
    const upgraded = await build();
    expect([upgraded.css.includes('color:blue'), upgraded.compiled]).toEqual([true, 1]);
    // And back, as a revert is: the entry names the version it was compiled from, in both directions.
    install('1.0.0');
    expect((await build()).css).toContain('color:red');
  },
  PROCESSES_MS,
);

test(
  "a package whose `exports` moves to another file is read again, the old one's bytes unchanged",
  async () => {
    install('1.0.0');
    await build();
    const dir = 'node_modules/.bun/ds@1.0.0/node_modules/ds';
    write(`${dir}/scss/next.scss`, '$brand: green;\n');
    const exported = { './tokens': './scss/next.scss' };
    write(
      `${dir}/package.json`,
      JSON.stringify({ name: 'ds', version: '1.0.1', exports: exported }),
    );
    expect((await build()).css).toContain('color:green');
  },
  PROCESSES_MS,
);

test(
  'a partial added where the sheet looks first shadows the package, as a cold compile reads it',
  async () => {
    install('1.0.0');
    await build();
    write('apps/web/ds/_tokens.scss', '$brand: gold;\n');
    expect((await build()).css).toContain('color:gold');
  },
  PROCESSES_MS,
);
