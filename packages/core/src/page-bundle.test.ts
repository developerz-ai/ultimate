// A browser island reads the page handle, the principal fence, the page's shared names and
// `UltimateError`; it must not carry a titles TABLE with them. Measured on the artifact: `Bun.build` with
// `minify: false` writes one `// <path>` banner per retained module, so the retained SET is read
// off the chunk and a regression names its file.
//
// Two entries, two claims. `@ultimat3/core/page` retains no titles table. The barrel is measured
// beside it and DOES retain both — the anchored `core-error-codes.ts` and `schema-error-codes.ts`
// ride every barrel import — which is the whole reason the subpath exists; if the barrel ever shakes clean, that
// assertion fails and the subpath can be deleted as a second import idiom (axiom 1).

import { afterAll, describe, expect, test } from 'bun:test';
// why: Bun ships no directory-removal API, and the fixture directory is this process's own.
import { rm } from 'node:fs/promises';
// why: Bun ships no path API; the entry is written INSIDE the package so `@ultimat3/core/page`
// resolves through the workspace, and each banner is resolved back to an absolute path.
import * as nodePath from 'node:path';
import { join, resolve } from 'node:path';

/** Gitignored repo-wide; one directory per process so concurrent runs never delete each other. */
const FIXTURE_DIR = join(import.meta.dir, '..', '.tmp', `page-bundle-${process.pid}`);
const PACKAGES = resolve(import.meta.dir, '..', '..');

afterAll(async () => {
  await rm(FIXTURE_DIR, { recursive: true, force: true });
});

const ENTRY = (specifier: string): string =>
  `import { onRescope, pageClient } from '${specifier}';\n` +
  'onRescope(() => {});\nglobalThis.probe = pageClient();\n';

async function build(
  name: string,
  specifier: string,
  minify: boolean,
  source: string = ENTRY(specifier),
): Promise<{ modules: string[]; bytes: number }> {
  const entry = join(FIXTURE_DIR, `${name}.ts`);
  await Bun.write(entry, source);
  const built = await Bun.build({ entrypoints: [entry], target: 'browser', format: 'esm', minify });
  const output = built.outputs[0];
  if (!built.success || output === undefined) {
    return expect.unreachable(`${name} did not bundle: ${built.logs.map(String).join('; ')}`);
  }
  const modules: string[] = [];
  for (const banner of bannerModules(await output.text(), PACKAGES, process.cwd())) {
    if (await Bun.file(banner.absolute).exists()) modules.push(banner.module);
  }
  return { modules: modules.sort(), bytes: output.size };
}

/** The slice of `node:path` a banner is read with — `path.win32` in the test that proves Windows. */
type PathApi = Pick<typeof nodePath, 'isAbsolute' | 'relative' | 'resolve' | 'sep'>;

/**
 * Each `// <path>` banner under `packagesDir`'s `src/` trees, named `<pkg>/src/<file>` with `/`
 * whatever the platform. Compared as a RELATIVE path, never as a `${packagesDir}/` prefix: on
 * Windows every resolved path is `\`-separated, so the prefix test matched nothing and each
 * module-set assertion read an empty list (windows-latest, 2026-10-05).
 */
function bannerModules(
  code: string,
  packagesDir: string,
  cwd: string,
  path: PathApi = nodePath,
): { module: string; absolute: string }[] {
  const found: { module: string; absolute: string }[] = [];
  for (const line of code.split('\n')) {
    if (!line.startsWith('// ')) continue;
    const absolute = path.resolve(cwd, line.slice(3));
    const inside = path.relative(packagesDir, absolute);
    if (inside === '' || inside.startsWith('..') || path.isAbsolute(inside)) continue;
    const module = inside.split(path.sep).join('/');
    if (module.includes('/src/')) found.push({ module, absolute });
  }
  return found;
}

describe('reading the retained set off the banners', () => {
  const chunk = (...banners: string[]): string =>
    banners.map((banner) => `// ${banner}\nvar x = 1;`).join('\n');

  test('a Windows checkout names each module with forward slashes, as on Linux', () => {
    const code = chunk(
      'packages/core/src/page-meta.ts',
      'packages\\core\\src\\record-sink.ts',
      'node_modules/other/src/index.js',
      'packages/core/package.json',
    );
    const read = bannerModules(code, 'D:\\a\\u\\packages', 'D:\\a\\u', nodePath.win32);
    expect(read).toEqual([
      { module: 'core/src/page-meta.ts', absolute: 'D:\\a\\u\\packages\\core\\src\\page-meta.ts' },
      {
        module: 'core/src/record-sink.ts',
        absolute: 'D:\\a\\u\\packages\\core\\src\\record-sink.ts',
      },
    ]);
  });

  test('a POSIX checkout reads the same names', () => {
    const code = chunk('packages/core/src/page-meta.ts', '../elsewhere/src/x.ts');
    expect(bannerModules(code, '/r/packages', '/r', nodePath.posix).map((b) => b.module)).toEqual([
      'core/src/page-meta.ts',
    ]);
  });
});

/**
 * A titles table: core's own and schema's, each a side-effect anchor the barrel loads. Any schema
 * module counts — except `error-docs.ts` (the one URL builder, 3 lines, no table) and
 * `error-brand.ts`, the one symbol `UltimateError` brands with: a leaf that
 * declares `Symbol.for('ultimate.error')` and imports nothing, split out of `errors.ts` so exactly
 * this edge carries no table. `iso-date.ts` is the other leaf: the one rule for a date string.
 */
const isTitlesTable = (module: string): boolean =>
  module === 'core/src/core-error-codes.ts' ||
  module === 'core/src/schema-error-codes.ts' ||
  (module.startsWith('schema/src/') &&
    module !== 'schema/src/error-brand.ts' &&
    module !== 'schema/src/iso-date.ts' &&
    module !== 'schema/src/error-docs.ts');

const THROWING_PAGE =
  "import { onRescope, pageClient, renderFixShellArg, UltimateError } from '@ultimat3/core/page';\n" +
  'onRescope(() => {});\n' +
  "globalThis.probe = [pageClient(), new UltimateError({ code: 'X_A', cause: 'c', fix: renderFixShellArg('v', '<v>') })];\n";

describe('the browser path to the page seam', () => {
  test('the handle and the fence retain exactly their four modules', async () => {
    const { modules } = await build('page', '@ultimat3/core/page', false);
    expect(modules.filter(isTitlesTable)).toEqual([]);
    expect(modules).toEqual([
      'core/src/client-scope.ts',
      'core/src/page-meta.ts',
      'core/src/pending-records.ts',
      'core/src/record-sink.ts',
    ]);
  }, 60_000);

  test('the handle and the fence stay under 1.5 kB minified (1,286 B as of 2026-09-22)', async () => {
    const { bytes } = await build('page-min', '@ultimat3/core/page', true);
    expect(bytes).toBeLessThan(1_536);
  }, 60_000);

  test('a page that also throws retains the class and the lookup, and no titles table', async () => {
    const { modules } = await build('throws', '', false, THROWING_PAGE);
    expect(modules.filter(isTitlesTable)).toEqual([]);
    expect(modules).toContain('core/src/errors.ts');
  }, 60_000);

  // measured: 4,096 B (2026-10-01), against 4,403. It was 3,789 on 2026-09-22 and 4,010 at 22.15.0.
  // why: +307 B, every byte of it in the modules `UltimateError` retains. +221 B before this
  // change — 21.0.0's client store (`03904536`) and the caller-facing fix renderers (`e82f562d`).
  // +86 B in it: three `X_SEAL_*` rows in `error-retry.ts`'s classification map (85 B — a job
  // opening a sealed column must not spend its retry policy on a missing key) and one `@` in
  // `error-render.ts`'s shell-safe set (a scoped package name is one word). The ceiling moves by
  // the measured growth and keeps the headroom it had: 4,096 + 307. The map is ONE table for the
  // server and the browser, so the browser carries rows for codes it never throws — the 85 B are
  // function on a worker and none in an island, and splitting the table is `error-retry.ts`'s to do.
  //
  // measured: 4,437 B (2026-11-09, Bun 1.4.4), 4,228 before. why: +209 B, `boundedCause` in the
  // constructor (`error-render.ts`): a cause is cut at 4 KiB, so a problem body's `detail` decoded
  // in the browser — a 3.6 MiB validation cause before plan 101's slice 02 — is bounded there too.
  // The ceiling moves by the measured growth: 4,403 + 209.
  test('the handle, the fence and UltimateError stay under 4,612 B minified (4,437 B as of 2026-11-09)', async () => {
    const { bytes } = await build('throws-min', '', true, THROWING_PAGE);
    expect(bytes).toBeLessThan(4_612);
  }, 60_000);

  // `clientTransport` alone: what an island that sends one request pays. An app measured its theme
  // switch at 3 kB before and 13 kB after adopting the transport, and asked whether a table rode
  // along. None does — the set below is the transport's own work: the fetch and its fence
  // (`client-dispatch`, `client-scope`), the problem+json decode and `Retry-After`
  // (`client-problem`, `client-wire`, `client-retry-after`), `UltimateError` with its renderers,
  // the records envelope and the page's store (`record-envelope`, `record-sink`, `pending-records`).
  //
  // measured: 11,395 B (2026-10-09, Bun 1.4.2) — 10,693 before this change, 10,622 before
  // `responseType`. why: +702 B, `wire-dates.ts`'s `reviveWireDates`: a read's `Date` reaches the
  // caller as a `Date` (`x-ultimate-dates`), where every app converted ISO strings by hand (#710).
  // The next whole kilobyte above the measurement. 11,950 B on 2026-11-04 (11,553 before): +397 B,
  // the dispatch marking a scoped page's first 401 as a lost session (`session-lost.ts`).
  // 12,325 B on 2026-11-05 (Bun 1.4.4, 11,950 before): +375 B, a session loss only from a 401 on
  // the page's own origin (`session-lost.ts` `isPageOrigin`) — another origin's 401 is not ours.
  test('clientTransport alone reaches no titles table and stays under 13 kB (12,325 B as of 2026-11-05)', async () => {
    const transport =
      "import { clientTransport } from '@ultimat3/core/page';\nglobalThis.probe = clientTransport;\n";
    const { modules } = await build('transport', '', false, transport);
    expect(modules.filter(isTitlesTable)).toEqual([]);
    expect(modules.filter((module) => !module.startsWith('core/src/'))).toEqual([
      'schema/src/error-brand.ts',
      'schema/src/error-docs.ts',
    ]);
    const { bytes } = await build('transport-min', '', true, transport);
    expect(bytes).toBeLessThan(13_312);
  }, 60_000);

  // `visibleInterval` alone: what an island that only polls pays. It reaches `UltimateError`
  // through `finiteOption` (a NaN wait is refused, never armed as 0) and the session-loss cell, and
  // never the transport. measured: 6,045 B (2026-11-05, Bun 1.4.4); the next whole kilobyte above.
  // 6,370 B later the same day: +325 B, `whileSessionHeld` and the `onRescope` it reaches — a poll
  // stopped by a lost session starts again when a principal next signs in.
  test('visibleInterval alone reaches no titles table and stays under 7 kB (6,370 B as of 2026-11-05)', async () => {
    const poll =
      "import { visibleInterval } from '@ultimat3/core/page';\nglobalThis.probe = visibleInterval;\n";
    const { modules } = await build('poll', '', false, poll);
    expect(modules.filter(isTitlesTable)).toEqual([]);
    expect(modules).not.toContain('core/src/client-dispatch.ts');
    const { bytes } = await build('poll-min', '', true, poll);
    expect(bytes).toBeLessThan(7_168);
  }, 60_000);

  // Everything the entry exports at once — the transport, the URL rule, the fence and the helpers a
  // browser hook uses — is the ceiling a realtime island can reach through this path.
  //
  // measured: 17,860 B (2026-10-09, Bun 1.4.2), against 18,432. why: +885 B, the read's instants
  // revived (`wire-dates.ts`, #710) and `DATES_HEADER` on the entry. 16,975 B on 2026-10-05,
  // against 17,408. It was 16,004 at the tip before
  // this change (15,470 on 2026-09-28). why: +971 B, what a browser reads off an http refusal it
  // never loaded the package for — `client-retry-after.ts` (the one `Retry-After` reader), the
  // `retry-after` rule in `retryForStatus`, `remoteTitleOf` + `UltimateError`'s `remoteTitle` (the
  // problem body's title for an unregistered code) — and the retry wait and a queued gate slot that `bump()`
  // and the caller's abort can now end. That is what let `@ultimat3/http`'s 11.5 kB leave every action island.
  // The next whole kilobyte above the measurement.
  //
  // measured: 20,549 B (2026-11-05, Bun 1.4.4), 18,366 before plan 101 wave 5a. why: +1,748 B,
  // `visibleInterval` (a poll a hidden tab and a lost session stop, where five adopters hand-rolled
  // one; 87 B of it backs off only on a failed run) and `onSessionLost`/`sessionIsLost`, the first
  // 401 said once; and +391 B, `fillTemplate`/`templateParams` (`route-path-template.ts`), joined
  // the entry in the same wave. The next whole kilobyte above the measurement.
  //
  // measured: 22,355 B (2026-11-05, Bun 1.4.4), 21,332 without this change. why: +1,023 B, plan
  // 101 wave 5b — +227 B, `fillWire` (the one pinned-URL/body split `rpc`, `queryClient` and
  // `useMutation` share), and +796 B, `renderedActionPin`/`renderedQueryPin` + `CLIENT_PINS_META`
  // (`client-paths-pins.ts`): a pinned action or query reached by NAME from the browser goes where
  // the server's `<meta name="ultimate-pins">` says, so no island ref restates a pin it could drift
  // from. The next whole kilobyte above the measurement.
  //
  // measured: 22,728 B (2026-11-09, Bun 1.4.4), 22,514 without this change. why: +214 B,
  // `boundedCause` in `UltimateError`'s constructor — every cause, the browser's included, is cut
  // at 4 KiB (plan 101 slice 02, K2). The next whole kilobyte above the measurement.
  //
  // measured: 32,269 B (2026-11-09, Bun 1.4.4), 22,728 without this change. why: +9,541 B, plan
  // 101 K6 — `@ultimat3/action`'s `rpc` reads this entry, never the barrel: +2,682 B, `clientStream`
  // and the decode helpers a typed client's refusal needs (`problemOf`, `FRAMEWORK_CODE`,
  // `remoteTitleOf`, `retryForStatus`, `withRequestId`, `withStatedDelay`, `registerErrorRetry`,
  // `deniedCallerFix`, `hasErrorCode`, `renderCauseValue`); +6,859 B, `clientFlight`, so an island
  // that opts into flight control stops pulling the barrel (`rpc` + it: 38,416 → 32,929 B). An
  // island pays only what it imports; this is the whole entry. The next whole kilobyte above it.
  //
  // measured: 35,150 B (2026-11-11, Bun 1.4.4), 32,707 without this change. why: +2,443 B,
  // `defineError` joins the entry (`define-error.ts`, `error-status-declared.ts`): an app's error
  // module is shared by its actions and its islands, and through the barrel each island that threw
  // one app code carried both titles tables — an adopter measured +11 kB on three routes. The next
  // whole kilobyte above the measurement.
  //
  // measured: 36,425 B (2026-11-14, Bun 1.4.4), 35,207 without this change. why: +1,218 B,
  // `defineError({ problemMeta, publicCause })` — the meta key rule, the app meta table
  // (`problem-meta-declared.ts`) and the public-cause set an island's error module now declares
  // through; no titles table joined. The next whole kilobyte above the measurement.
  //
  // measured: 37,055 B (2026-11-18, Bun 1.4.4), 36,872 without this change. why: +183 B, a queued
  // write's binding: `CLIENT_REPLAY_SCOPE_HEADER`, `principalScopeName` and `isSessionRefusalCode`,
  // which the outbox reads here so a replay names its owner. The next whole kilobyte above it.
  //
  // measured: 40,488 B (2026-12-24, Bun 1.5.0), 37,785 without this change. why: +2,703 B, the ten
  // names `@ultimat3/ui`, money, time and i18n format with: `DEFAULT_LOCALE`, `assertLocale`,
  // `cachedFormatter`, `canonicalLocale`, `isIsoDateTime`, `Direction`, `directionOf`,
  // `localizePath`, `safeUrl`, `renderFixLiteral`. Read off the barrel instead, they put 5 kB of
  // titles in every island that shows a price or a date. An island pays for the ones it imports
  // (33 to 543 B each). The next whole kilobyte above the measurement.
  test('the whole entry reaches no titles table and stays under 40 kB (40,488 B as of 2026-12-24)', async () => {
    const whole = "import * as page from '@ultimat3/core/page';\nglobalThis.probe = page;\n";
    const { modules } = await build('whole', '', false, whole);
    expect(modules.filter(isTitlesTable)).toEqual([]);
    const { bytes } = await build('whole-min', '', true, whole);
    expect(bytes).toBeLessThan(40_960);
  }, 60_000);

  // The barrel PARSES every module it names before shaking; a static `node:zlib` import in
  // `image/png-pixels.ts` made every browser build of it warn, whatever the island used (resolved
  // at the call since 2026-11-09). The page entry must never reach a server module at all: no
  // warning, no `image/` module retained.
  test('the whole entry reaches no server module and builds without a warning', async () => {
    const source = "import * as page from '@ultimat3/core/page';\nglobalThis.probe = page;\n";
    const entry = join(FIXTURE_DIR, 'whole-quiet.ts');
    await Bun.write(entry, source);
    const built = await Bun.build({ entrypoints: [entry], target: 'browser', format: 'esm' });
    expect(built.logs.map(String)).toEqual([]);
    const { modules } = await build('whole-modules', '', false, source);
    expect(modules.filter((module) => module.includes('/image/'))).toEqual([]);
  }, 60_000);

  // The barrel's half of the same claim: parsing every module it names, it still reaches no
  // `node:` import a browser polyfill cannot satisfy. `png-pixels.ts` resolves `node:zlib` at the call.
  test('the barrel builds for a browser without a warning', async () => {
    const entry = join(FIXTURE_DIR, 'barrel-quiet.ts');
    await Bun.write(entry, ENTRY('@ultimat3/core'));
    const built = await Bun.build({ entrypoints: [entry], target: 'browser', format: 'esm' });
    expect(built.logs.map(String)).toEqual([]);
  }, 60_000);

  test('the barrel still drags both titles tables — the reason the subpath exists', async () => {
    const { modules } = await build('barrel', '@ultimat3/core', false);
    expect(modules.filter(isTitlesTable).length).toBeGreaterThan(0);
  }, 60_000);
});

// Core's own 40 titles are a side-effect anchor the BARREL loads (`core-error-codes.ts`), so a
// module that only constructs an `UltimateError` pays for the class and the registry lookup, never
// the table: an untitled code renders humanised, and the barrel is what titles it.
describe("UltimateError's own subgraph", () => {
  const THROWS =
    // JSON-quoted: a raw Windows path in single quotes reads `\\u…` as an escape — a Syntax Error.
    `import { UltimateError } from ${JSON.stringify(join(import.meta.dir, 'errors.ts'))};\n` +
    "globalThis.probe = new UltimateError({ code: 'X_A', cause: 'c', fix: 'f' });\n";

  test('excludes the core titles table', async () => {
    const { modules } = await build('errors', '', false, THROWS);
    expect(modules).toContain('core/src/errors.ts');
    expect(modules).not.toContain('core/src/core-error-codes.ts');
  }, 60_000);

  test('the barrel still loads it, so every core code is titled through @ultimat3/core', async () => {
    const { modules } = await build('titled', '@ultimat3/core', false);
    expect(modules).toContain('core/src/core-error-codes.ts');
  }, 60_000);
});
