// A static build over an app whose own styles barrel forwards a `shimmer` beside `@ultimat3/ui`'s
// tokens. Sass refuses the second forward in every stylesheet that loads the barrel, and the build
// used to report one `X_PRERENDER_FAILED` per such sheet, each wrapped again: dozens of lines
// naming the symptom, none naming the two definitions or the fix.

import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
// why: Bun has no recursive remove, symlink or chmod primitive.
import { chmodSync, mkdirSync, rmSync, symlinkSync } from 'node:fs';
// why: Bun exposes no path-join primitive; Bun.file and import() take one already joined.
import { join } from 'node:path';
import { clearRoutes } from '@ultimat3/render';
import { clearStylesheets } from '@ultimat3/render/server';
import { prerenderSite } from './prerender';
import { prerenderLoadFailure, splitSassClashes } from './prerender-sass-clash';
import { processRoot } from './process-root-fixture';

// Inside the package, so the fixture's `@ultimat3/*` imports resolve.
const ROOT = processRoot(join(import.meta.dir, '..', '.prerender-sass-clash-fixture'));
const OUT = join(ROOT, 'static');
const UI = join(import.meta.dir, '..', '..', 'ui');

const page = (name: string): string =>
  [
    "import styles from './page.module.scss';",
    "import { defineRoute } from '@ultimat3/render';",
    "export const route = defineRoute({ render: 'static' });",
    `export default function Page() { return <main class={styles.card}>${name}</main>; }`,
    '',
  ].join('\n');

const sheet = (depth: string): string =>
  `@use '${depth}shared/tokens' as t;\n.card { @include t.shimmer; }\n`;

beforeEach(async () => {
  clearRoutes();
  rmSync(ROOT, { recursive: true, force: true });
  await Bun.write(
    join(ROOT, 'package.json'),
    JSON.stringify({ name: 'sass-clash', version: '1.0.0' }),
  );
  // The app depends on `@ultimat3/ui`, as an adopter's does: the real tokens, not a stand-in.
  mkdirSync(join(ROOT, 'node_modules', '@ultimat3'), { recursive: true });
  symlinkSync(UI, join(ROOT, 'node_modules', '@ultimat3', 'ui'), 'dir');
  await Bun.write(
    join(ROOT, 'apps/web/shared/tokens.scss'),
    "@forward '@ultimat3/ui/tokens';\n@forward 'effects';\n",
  );
  await Bun.write(
    join(ROOT, 'apps/web/shared/_effects.scss'),
    "// the app's own sweep\n@mixin shimmer {\n  opacity: 0.5;\n}\n",
  );
  for (const [dir, depth] of [
    ['apps/web/site', '../'],
    ['apps/web/site/about', '../../'],
    ['apps/web/site/pricing', '../../'],
  ] as const) {
    await Bun.write(join(ROOT, dir, 'page.tsx'), page(dir));
    await Bun.write(join(ROOT, dir, 'page.module.scss'), sheet(depth));
  }
});

afterEach(() => {
  clearRoutes();
  clearStylesheets();
  rmSync(ROOT, { recursive: true, force: true });
});

describe('x build --target static over an app member that clashes with a ui token', () => {
  test('is ONE X_SASS_MEMBER_CLASH naming both definitions and the hide fix', async () => {
    const thrown = await prerenderSite({ root: ROOT, out: OUT, origin: 'https://example.test' })
      .then(() => undefined)
      .catch((error: unknown) => error);

    expect(thrown).toBeUltimateError('X_SASS_MEMBER_CLASH');
    const clash = thrown as { cause: string; fix: string };
    // Both definitions, at their lines: the app's partial and the tokens' own effects file.
    expect(clash.cause).toContain('mixin `shimmer`');
    expect(clash.cause).toContain('apps/web/shared/_effects.scss:2');
    expect(clash.cause).toContain('@ultimat3/ui/src/tokens/_effects.scss:');
    // Once, however many sheets met it — never a wrapper per page.
    expect(clash.cause.match(/X_PRERENDER_FAILED/g)).toBeNull();
    expect(clash.cause.split('apps/web/shared/_effects.scss:2').length).toBe(2);
    // The fix is the edit, at the app's own forward — `@use` takes no `hide`.
    expect(clash.fix).toContain('apps/web/shared/tokens.scss');
    expect(clash.fix).toContain("@forward '@ultimat3/ui/tokens' hide shimmer;");
  }, 60_000);

  // #1786 item 3, end to end: the compiler locates the clash in the barrel the pages load, the
  // finding keeps that location, and the fix is the hide on the forward Sass refused.
  test('a clash between two app modules in a loaded barrel names that barrel and line', async () => {
    await Bun.write(join(ROOT, 'apps/web/shared/tokens.scss'), "@forward 'a';\n@forward 'b';\n");
    await Bun.write(join(ROOT, 'apps/web/shared/_a.scss'), '$zz-clash: 1;\n');
    await Bun.write(join(ROOT, 'apps/web/shared/_b.scss'), '$zz-clash: 2;\n');
    // Pages at paths no earlier test imported: Bun keeps a module's failed load for the process.
    rmSync(join(ROOT, 'apps/web/site'), { recursive: true, force: true });
    await Bun.write(join(ROOT, 'apps/web/site/barrel/page.tsx'), page('barrel'));
    await Bun.write(join(ROOT, 'apps/web/site/barrel/page.module.scss'), sheet('../../'));
    const thrown = await prerenderSite({ root: ROOT, out: OUT, origin: 'https://example.test' })
      .then(() => undefined)
      .catch((error: unknown) => error);
    expect(thrown).toBeUltimateError('X_SASS_MEMBER_CLASH');
    const clash = thrown as { cause: string; fix: string };
    expect(clash.cause).toContain('apps/web/shared/tokens.scss forwards both');
    expect(clash.fix).toContain(
      "edit apps/web/shared/tokens.scss:2 — @forward 'b' hide $zz-clash;",
    );
  }, 60_000);
});

const failed = (sheet: string, said: string) => ({
  code: 'X_PRERENDER_FAILED',
  cause: `/abs/${sheet} did not compile: Error: ${said}`,
  fix: 'space(4)',
});

describe('splitSassClashes', () => {
  test('folds every sheet that met one member into one clash, and leaves other findings', () => {
    const other = { code: 'X_ASSET_MISSING', cause: 'logo.svg is not in the table', fix: 'x' };
    const { clashes, rest } = splitSassClashes([
      failed('a.module.scss', 'Two forwarded modules both define a mixin named shimmer.'),
      failed('b.module.scss', 'Two forwarded modules both define a mixin named shimmer.'),
      failed('c.module.scss', 'This module and the new module both define a variable named $gap.'),
      other,
    ]);
    expect(clashes).toEqual([
      {
        kind: 'mixin',
        name: 'shimmer',
        sheets: ['/abs/a.module.scss', '/abs/b.module.scss'],
        via: 'forward',
      },
      // Sass's own-definition spelling is kept: the cause tells it apart from two forwards.
      { kind: 'variable', name: 'gap', sheets: ['/abs/c.module.scss'], via: 'forward', own: true },
    ]);
    expect(rest).toEqual([other]);
  });

  test('a checkout path with a space still folds, behind a wrapper or not', () => {
    const said = 'Two forwarded modules both define a mixin named shimmer.';
    const { clashes, rest } = splitSassClashes([
      failed('My Apps/a.module.scss', said),
      {
        code: 'X_PRERENDER_FAILED',
        cause: `importing page.tsx: /abs/My Apps/b.module.scss did not compile: Error: ${said}`,
        fix: 'space(4)',
      },
    ]);
    expect(rest).toEqual([]);
    expect(clashes[0]?.sheets).toEqual([
      '/abs/My Apps/a.module.scss',
      '/abs/My Apps/b.module.scss',
    ]);
  });

  test('a member two `@use … as *` both load is a clash too, told apart from a forward', () => {
    const said = 'This mixin named shimmer is available from multiple global modules.';
    const { clashes } = splitSassClashes([failed('a.module.scss', said)]);
    expect(clashes).toEqual([
      { kind: 'mixin', name: 'shimmer', sheets: ['/abs/a.module.scss'], via: 'use' },
    ]);
  });
});

describe('prerenderLoadFailure', () => {
  test('a `@use … as *` clash names the sheet to namespace, not a hide `@use` cannot take', async () => {
    const sheet = join(ROOT, 'apps/web/site/page.module.scss');
    const error = await prerenderLoadFailure(ROOT, [
      {
        code: 'X_PRERENDER_FAILED',
        cause: `${sheet} did not compile: This mixin named shimmer is available from multiple global modules.`,
        fix: 'space(4)',
      },
    ]);
    expect(error).toBeUltimateError('X_SASS_MEMBER_CLASH');
    expect(error.cause).toContain('two `@use … as *`');
    expect(error.fix).toContain('edit apps/web/site/page.module.scss');
    expect(error.fix).toContain('as t;');
  });

  test('a load with no clash is the load failure it always was', async () => {
    const error = await prerenderLoadFailure(ROOT, [failed('a.scss', 'expected ";".')]);
    expect(error).toBeUltimateError('X_BUILD_FAILED');
  });

  test('a clash beside another finding is one row inside the load failure', async () => {
    const error = await prerenderLoadFailure(ROOT, [
      failed('a.module.scss', 'Two forwarded modules both define a mixin named shimmer.'),
      failed('b.module.scss', 'Two forwarded modules both define a mixin named shimmer.'),
      { code: 'X_ASSET_MISSING', cause: 'logo.svg is not in the table', fix: 'x' },
    ]);
    expect(error).toBeUltimateError('X_BUILD_FAILED');
    expect(error.cause.match(/X_SASS_MEMBER_CLASH/g)?.length).toBe(1);
    expect(error.cause).toContain('X_ASSET_MISSING');
  });

  test('`@mixin shimmer-fast` is not a definition of `shimmer`', async () => {
    await Bun.write(
      join(ROOT, 'apps/web/shared/_fast.scss'),
      '@mixin shimmer-fast {\n  opacity: 1;\n}\n',
    );
    const error = await prerenderLoadFailure(ROOT, [
      failed('a.scss', 'Two forwarded modules both define a mixin named shimmer.'),
    ]);
    expect(error.cause).toContain('apps/web/shared/_effects.scss:2');
    expect(error.cause).not.toContain('_fast.scss');
  });

  test('an unreadable stylesheet is skipped, never the error that replaces the clash', async () => {
    const locked = join(ROOT, 'apps/web/shared/_locked.scss');
    await Bun.write(locked, '$x: 1;\n');
    chmodSync(locked, 0o000);
    const error = await prerenderLoadFailure(ROOT, [
      failed('a.scss', 'Two forwarded modules both define a mixin named shimmer.'),
    ]);
    expect(error).toBeUltimateError('X_SASS_MEMBER_CLASH');
    expect(error.cause).toContain('apps/web/shared/_effects.scss:2');
  });

  test('a variable is hidden as $name, appended to a hide the forward already has', async () => {
    await Bun.write(
      join(ROOT, 'apps/web/shared/tokens.scss'),
      "@forward '@ultimat3/ui/tokens' hide shimmer;\n@forward 'vars';\n",
    );
    await Bun.write(join(ROOT, 'apps/web/shared/_vars.scss'), '$motion-fast: 1ms;\n');
    const error = await prerenderLoadFailure(ROOT, [
      failed('a.scss', 'Two forwarded modules both define a variable named motion_fast.'),
    ]);
    expect(error).toBeUltimateError('X_SASS_MEMBER_CLASH');
    expect(error.cause).toContain('apps/web/shared/_vars.scss:1');
    expect(error.fix).toContain("@forward '@ultimat3/ui/tokens' hide shimmer, $motion_fast;");
  });

  test('a forward with a trailing comment gets its hide before the `;`, the comment kept', async () => {
    await Bun.write(
      join(ROOT, 'apps/web/shared/tokens.scss'),
      "@forward '@ultimat3/ui/tokens'; // shared tokens\n@forward 'effects';\n",
    );
    const error = await prerenderLoadFailure(ROOT, [
      failed('a.scss', 'Two forwarded modules both define a mixin named shimmer.'),
    ]);
    expect(error.fix).toContain("@forward '@ultimat3/ui/tokens' hide shimmer; // shared tokens");
  });

  test('of two barrels forwarding the tokens, the fix edits the one that forwards the clash', async () => {
    await Bun.write(
      join(ROOT, 'apps/web/shared/a-plain.scss'),
      "@forward '@ultimat3/ui/tokens';\n@forward 'layout';\n",
    );
    await Bun.write(join(ROOT, 'apps/web/shared/_layout.scss'), '$gutter: 1rem;\n');
    const error = await prerenderLoadFailure(ROOT, [
      failed('a.scss', 'Two forwarded modules both define a mixin named shimmer.'),
    ]);
    expect(error.fix).toContain('edit apps/web/shared/tokens.scss:1');
    expect(error.fix).not.toContain('a-plain.scss');
  });

  // #1774: two of the app's own modules, forwarded by one app barrel. The fix grepped for the
  // member and said rename; the barrel and its one-line `hide` were never named.
  test('a clash between two app modules names the forwarding barrel and its hide', async () => {
    await Bun.write(join(ROOT, 'apps/web/styles/_a.scss'), '// a\n$zz-clash: 1;\n');
    await Bun.write(join(ROOT, 'apps/web/styles/_b.scss'), '// b\n$zz-clash: 2;\n');
    await Bun.write(join(ROOT, 'apps/web/styles/_barrel.scss'), "@forward 'a';\n@forward 'b';\n");
    const error = await prerenderLoadFailure(ROOT, [
      failed('a.scss', 'Two forwarded modules both define a variable named zz-clash.'),
    ]);
    expect(error.cause).toContain('apps/web/styles/_barrel.scss');
    expect(error.fix).toContain(
      "edit apps/web/styles/_barrel.scss:2 — @forward 'b' hide $zz-clash;",
    );
    expect(error.cause).not.toContain('@ultimat3/ui/tokens');
  });

  test('the barrel is found the way Sass resolves: plain, partial and _index', async () => {
    await Bun.write(join(ROOT, 'apps/web/styles/a.scss'), '@mixin zz { a: 1; }\n');
    await Bun.write(join(ROOT, 'apps/web/styles/deep/_index.scss'), "@forward 'inner';\n");
    await Bun.write(join(ROOT, 'apps/web/styles/deep/_inner.scss'), '@mixin zz { a: 2; }\n');
    // A look-alike forwarding one side only is not the barrel.
    await Bun.write(join(ROOT, 'apps/web/styles/_one.scss'), "@forward 'a';\n@forward 'none';\n");
    await Bun.write(join(ROOT, 'apps/web/styles/_both.scss'), "@forward 'a';\n@forward 'deep';\n");
    const error = await prerenderLoadFailure(ROOT, [
      failed('a.scss', 'Two forwarded modules both define a mixin named zz.'),
    ]);
    expect(error.fix).toContain("edit apps/web/styles/_both.scss:2 — @forward 'deep' hide zz;");
    expect(error.cause).not.toContain('_one.scss');
  });

  // #1786 item 3: Sass located the clash in a partial and `compileStylesheet` keeps it, so the
  // barrel is the one the compiler named — never a guess among look-alikes.
  test('the partial Sass named is the barrel, at the line it named', async () => {
    await Bun.write(join(ROOT, 'apps/web/styles/_a.scss'), '$zz-clash: 1;\n');
    await Bun.write(join(ROOT, 'apps/web/styles/_b.scss'), '$zz-clash: 2;\n');
    await Bun.write(join(ROOT, 'apps/web/styles/_x.scss'), "@forward 'a';\n@forward 'b';\n");
    await Bun.write(join(ROOT, 'apps/web/styles/_y.scss'), "@forward 'b';\n@forward 'a';\n");
    const said = `Two forwarded modules both define a variable named $zz-clash. (in ${join(ROOT, 'apps/web/styles/_y.scss')}:2)`;
    const error = await prerenderLoadFailure(ROOT, [failed('page.module.scss', said)]);
    expect(error).toBeUltimateError('X_SASS_MEMBER_CLASH');
    expect(error.cause).toContain('apps/web/styles/_y.scss:2');
    expect(error.fix).toContain("edit apps/web/styles/_y.scss:2 — @forward 'a' hide $zz-clash;");
  });

  test('a partial whose path holds parentheses keeps its location', async () => {
    await Bun.write(join(ROOT, 'shop (copy)/_a.scss'), '$zz-clash: 1;\n');
    await Bun.write(join(ROOT, 'shop (copy)/_b.scss'), '$zz-clash: 2;\n');
    await Bun.write(join(ROOT, 'shop (copy)/_barrel.scss'), "@forward 'b';\n@forward 'a';\n");
    await Bun.write(join(ROOT, 'shop (copy)/_aa.scss'), "@forward 'a';\n@forward 'b';\n");
    const said = `Two forwarded modules both define a variable named $zz-clash. (in ${join(ROOT, 'shop (copy)/_barrel.scss')}:2)`;
    const error = await prerenderLoadFailure(ROOT, [failed('page.module.scss', said)]);
    expect(error.fix).toContain("edit shop (copy)/_barrel.scss:2 — @forward 'a' hide $zz-clash;");
  });

  // One member, two partials: each is its own edit. Folded by member alone, the second page kept
  // failing after the one fix the report named.
  test('one member clashing in two partials is two edits; one partial met twice is one', async () => {
    await Bun.write(join(ROOT, 'apps/web/styles/_a.scss'), '$gap: 1;\n');
    await Bun.write(join(ROOT, 'apps/web/styles/_b.scss'), '$gap: 2;\n');
    await Bun.write(join(ROOT, 'apps/web/styles/_x.scss'), "@forward 'a';\n@forward 'b';\n");
    await Bun.write(join(ROOT, 'apps/web/styles/_y.scss'), "@forward 'b';\n@forward 'a';\n");
    const at = (file: string): string =>
      `Two forwarded modules both define a variable named gap. (in ${join(ROOT, 'apps/web/styles', file)}:2)`;
    const error = await prerenderLoadFailure(ROOT, [
      failed('one.module.scss', at('_x.scss')),
      failed('two.module.scss', at('_y.scss')),
      failed('three.module.scss', at('_y.scss')),
    ]);
    expect(error.fix).toContain("edit apps/web/styles/_x.scss:2 — @forward 'b' hide $gap;");
    expect(error.fix).toContain("edit apps/web/styles/_y.scss:2 — @forward 'a' hide $gap;");
    expect(error.fix.split('_y.scss:2').length).toBe(2);
  });

  // A ui token of the same name is not what clashed when the barrel Sass named never loads them.
  test('the forward Sass named wins over a same-named ui token its barrel never loads', async () => {
    await Bun.write(join(ROOT, 'apps/web/styles/_one.scss'), '@mixin shimmer { a: 1; }\n');
    await Bun.write(join(ROOT, 'apps/web/styles/_two.scss'), '@mixin shimmer { a: 2; }\n');
    await Bun.write(join(ROOT, 'apps/web/styles/_fx.scss'), "@forward 'one';\n@forward 'two';\n");
    const said = `Two forwarded modules both define a mixin named shimmer. (in ${join(ROOT, 'apps/web/styles/_fx.scss')}:2)`;
    const error = await prerenderLoadFailure(ROOT, [failed('page.module.scss', said)]);
    expect(error.fix).toContain("edit apps/web/styles/_fx.scss:2 — @forward 'two' hide shimmer;");
    expect(error.cause).toContain('apps/web/styles/_fx.scss forwards both');
  });

  test("Sass's own-definition clash is told as one, never as two forwards", async () => {
    await Bun.write(join(ROOT, 'apps/web/styles/_a.scss'), '$zz-clash: 1;\n');
    await Bun.write(join(ROOT, 'apps/web/styles/_own.scss'), "$zz-clash: 0;\n@forward 'a';\n");
    const said = `This module and the new module both define a variable named $zz-clash. (in ${join(ROOT, 'apps/web/styles/_own.scss')}:2)`;
    const error = await prerenderLoadFailure(ROOT, [failed('page.module.scss', said)]);
    expect(error.cause).not.toContain('forwards both');
    expect(error.cause).toContain(
      'apps/web/styles/_own.scss defines it beside the module it forwards',
    );
    expect(error.fix).toContain("edit apps/web/styles/_own.scss:2 — @forward 'a' hide $zz-clash;");
  });

  test('a forward that hides the member reaches nothing: that barrel is not the clash', async () => {
    await Bun.write(join(ROOT, 'apps/web/styles/_a.scss'), '$gap: 1;\n');
    await Bun.write(join(ROOT, 'apps/web/styles/_b.scss'), '$gap: 2;\n');
    await Bun.write(
      join(ROOT, 'apps/web/styles/_early.scss'),
      "@forward 'a' hide $gap;\n@forward 'b';\n",
    );
    await Bun.write(join(ROOT, 'apps/web/styles/_late.scss'), "@forward 'a';\n@forward 'b';\n");
    const error = await prerenderLoadFailure(ROOT, [
      failed('a.scss', 'Two forwarded modules both define a variable named gap.'),
    ]);
    expect(error.fix).toContain("edit apps/web/styles/_late.scss:2 — @forward 'b' hide $gap;");
  });

  test('a `@use … as *` clash in a partial names the partial to namespace in', async () => {
    const partial = join(ROOT, 'apps/web/styles/_cards.scss');
    const said = `This mixin named shimmer is available from multiple global modules. (in ${partial}:3)`;
    const error = await prerenderLoadFailure(ROOT, [failed('page.module.scss', said)]);
    expect(error.fix).toContain('edit apps/web/styles/_cards.scss:3 — load one of the two');
  });

  test('several clashes read each app stylesheet once, not once per member', async () => {
    await Bun.write(join(ROOT, 'apps/web/shared/_vars.scss'), '$motion-fast: 1ms;\n');
    const reads = new Map<string, number>();
    const file = Bun.file;
    const spy = spyOn(Bun, 'file').mockImplementation(((path: string) => {
      reads.set(String(path), (reads.get(String(path)) ?? 0) + 1);
      return file(path);
    }) as typeof Bun.file);
    try {
      await prerenderLoadFailure(ROOT, [
        failed('a.scss', 'Two forwarded modules both define a mixin named shimmer.'),
        failed('a.scss', 'Two forwarded modules both define a variable named motion_fast.'),
      ]);
    } finally {
      spy.mockRestore();
    }
    const appReads = [...reads].filter(([path]) => path.startsWith(join(ROOT, 'apps')));
    expect(appReads.length).toBeGreaterThan(0);
    expect(appReads.filter(([, count]) => count > 1)).toEqual([]);
  });
});
