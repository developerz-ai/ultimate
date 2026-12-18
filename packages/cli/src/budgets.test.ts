// The budget gate's own contract: a blown budget fails, and — the case this file exists for — a
// declared budget nothing measured fails too. A route that clears `x verify` without ever being
// weighed is the false green axiom 5 forbids.

import { describe, expect, test } from 'bun:test';
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive; Bun.file and import() take one already joined.
import { join } from 'node:path';
import type { RouteFact } from '@ultimat3/manifest';
import { buildManifest } from '@ultimat3/manifest';
import {
  clearRoutes,
  defineRoute,
  type RouteMetaFn,
  registerMountedRoutes,
  registerRoute,
} from '@ultimat3/render';
import type { BuildStats } from './budgets';
import {
  BUILD_STATS_FILE,
  BUILD_STATS_RULES,
  checkBudgets,
  readBuildStats,
  writeBuildStats,
} from './budgets';
import { FRAMEWORK_INLINE_SCRIPTS, FRAMEWORK_SCRIPTS, measureDocumentJs } from './budgets-measure';
import { processRoot } from './process-root-fixture';
import type { StaticReport } from './static-report';
import { staticReportData } from './static-report';
import { SW_REGISTER_PATH } from './sw-artifacts';

/** What the rules were when `BUILD_STATS_RULES` was last set. Re-pin only together with a bump. */
const RULES_PIN = { rules: 7, fingerprint: 'e3af3979cb666cb3' } as const;

const manifestOf = (...routes: readonly RouteFact[]) =>
  buildManifest({ app: { name: 'fixture', version: '1.0.0' }, routes });

const route = (url: string, budget?: RouteFact['budget']): RouteFact => ({
  url,
  render: 'static',
  ...(budget === undefined ? {} : { budget }),
});

const meta = (() => ({ title: 'T' })) as unknown as RouteMetaFn;

const stats = (...routes: BuildStats['routes']): BuildStats => ({ routes });

/** The shape `x build --target static --json` spreads into `data` — what the `fix:` promises. */
const EMPTY_REPORT: StaticReport = {
  target: 'static',
  out: '/app/.x/static',
  buildId: 'b1',
  emitted: [],
  skipped: [],
  unmeasured: [],
  serviceWorkerWarnings: [],
};

/**
 * The total alone. It was `budgets.ts`'s own `measureJsBytes` export, whose doc named "a caller
 * with nothing to say about which module was the heavy one" — and the only caller it ever had was
 * this file. A one-line projection belongs beside its one reader.
 */
const jsBytesOf = async (html: string, out: string): Promise<number> =>
  (await measureDocumentJs(html, out)).jsBytes;

describe('unit · budgets', () => {
  test('a declared JS budget with no measurement is a finding, not a pass', () => {
    const findings = checkBudgets(
      manifestOf(route('/pricing', { js: '20kb' })),
      undefined,
      [],
      // The locator is the file an agent opens, never the URL; the route is still reachable
      // under `--json` in `meta.route`, and the cause already spells it for the terminal.
      (url) => (url === '/pricing' ? 'apps/web/site/pricing/page.tsx' : undefined),
    );
    expect(findings.map((finding) => finding.code)).toEqual(['X_BUDGET_UNMEASURED']);
    expect(findings[0]?.cause).toContain('/pricing');
    expect(findings[0]?.cause).toContain('JS');
    expect(findings[0]?.cause).toContain(BUILD_STATS_FILE);
    expect(findings[0]?.fix).toBe('x build --target static --json && x verify --json');
    expect(findings[0]?.at).toBe('apps/web/site/pricing/page.tsx');
    expect(findings[0]?.meta?.['route']).toBe('/pricing');
  });

  // A route no file declares has no path to open, so `at` is omitted rather than filled with the
  // URL — and the route is not lost for that: `meta.route` carries it either way.
  test('a budgeted route no file declares carries no locator, and still names its route in meta', () => {
    const findings = checkBudgets(
      manifestOf(route('/pricing', { js: '20kb' })),
      undefined,
      [],
      () => undefined,
    );
    expect(findings[0]?.at).toBeUndefined();
    expect(findings[0]?.meta?.['route']).toBe('/pricing');
    expect(findings[0]?.cause).toContain('/pricing');
  });

  // Two conditions, two instructions. "No build has run" is closed by one command for every route
  // at once; "a build ran and has no row for this one" is not closed by running it again — the
  // report's own `unmeasured` list is where that answer is. One cause for both sent a reader to
  // re-run a build that had already done everything it was going to do.
  test('a build that ran and missed the route says so, and does not ask for a rebuild alone', () => {
    const built = checkBudgets(manifestOf(route('/pricing', { js: '20kb' })), stats());
    expect(built[0]?.cause).toContain('the build ran and could not weigh it');
    // NOT `toContain('unmeasured')`, which is what this asserted while the list did not exist:
    // the word appeared in the fix line, `x build --target static --json` printed no such key, and
    // an author who ran the instruction verbatim got nothing. The key the fix NAMES is resolved
    // out of the fix itself and looked up in what that command really prints.
    const named = /"([a-z]+)" list/.exec(built[0]?.fix ?? '')?.[1];
    // The fix line naming no list at all is the same defect as it naming the wrong one, so it is a
    // failure here rather than a `?? ''` that would make the lookup below ask about an empty key.
    if (named === undefined) expect.unreachable('the fix line names no report list');
    expect(named).toBe('unmeasured');
    expect(Object.keys(staticReportData(EMPTY_REPORT))).toContain(named);
    const never = checkBudgets(manifestOf(route('/pricing', { js: '20kb' })), undefined);
    expect(never[0]?.cause).toContain('no build has written');
    expect(never[0]?.fix).toBe('x build --target static --json && x verify --json');
    expect(built[0]?.cause).not.toBe(never[0]?.cause);
  });

  test('a route that declares no budget and was never measured is not a finding', () => {
    expect(checkBudgets(manifestOf(route('/about')), undefined)).toEqual([]);
  });

  test('a measured route over its JS budget names the import chain that caused it', () => {
    const findings = checkBudgets(
      manifestOf(route('/dash', { js: '10kb' })),
      stats({ path: '/dash', jsBytes: 40_000, heaviestChain: ['/dash', 'chart.ts'] }),
    );
    expect(findings.map((finding) => finding.code)).toEqual(['X_BUDGET_EXCEEDED']);
    expect(findings[0]?.cause).toContain('/dash -> chart.ts');
  });

  // `at` is the same file the fix edits — one place, not two that can drift apart.
  test('the locator and the fix name one file', () => {
    const findings = checkBudgets(
      manifestOf(route('/dash', { js: '10kb' })),
      stats({ path: '/dash', jsBytes: 40_961 }),
      [],
      () => 'apps/web/app/dash/page.tsx',
    );
    expect(findings[0]?.at).toBe('apps/web/app/dash/page.tsx');
    expect(findings[0]?.fix).toContain('edit apps/web/app/dash/page.tsx');
  });

  test('the JS fix is the paste: the route file, the next whole kb, the measured bytes and a why', () => {
    const findings = checkBudgets(
      manifestOf(route('/dash', { js: '10kb' })),
      stats({ path: '/dash', jsBytes: 40_961 }),
      [],
      (url) => (url === '/dash' ? 'apps/web/app/dash/page.tsx' : undefined),
    );
    expect(findings[0]?.fix).toBe(
      "edit apps/web/app/dash/page.tsx — set budget: { js: '41kb' } with // measured: 40961 B (x build --target static) — why: <the function it buys> directly above it, then x manifest (x.manifest.json carries the budget); or x routes --json for the chain and move the heavy import behind hydrate: 'interaction'",
    );
  });

  // one adopter: the raise alone left the committed x.manifest.json behind the page, and CI
  // went red X_PROJECTION_DRIFT on the next push.
  test('a raised budget is re-projected: the fix regenerates the committed manifest', () => {
    const findings = checkBudgets(
      manifestOf(route('/dash', { js: '10kb' })),
      stats({ path: '/dash', jsBytes: 40_961 }),
      [],
      () => undefined,
    );
    const raise = findings[0]?.fix.split('; or ')[0] ?? '';
    expect(raise).toContain('then x manifest');
  });

  test('a mounted path an app file CLAIMED is that file’s to edit; an unclaimed one is no file', () => {
    clearRoutes();
    const guard = { permission: 'admin:read' } as const;
    const config = defineRoute({ render: 'ssr', offline: 'network-only', policy: guard, meta });
    registerMountedRoutes(
      {
        key: '/admin',
        by: 'defineAdmin',
        file: '@ultimat3/admin',
        surface: 'app',
        claimable: (path, given) => path === '/admin/ops' && given === config,
      },
      ['/admin/ops', '/admin/audit'].map((path) => ({ path, config, permissions: ['admin:read'] })),
    );
    registerRoute({ file: 'apps/admin/app/admin/ops/page.tsx', config });
    const fixOf = (url: string): string | undefined =>
      checkBudgets(manifestOf(route(url, { js: '1kb' })), stats({ path: url, jsBytes: 4_096 }))[0]
        ?.fix;
    expect(fixOf('/admin/ops')).toContain('edit apps/admin/app/admin/ops/page.tsx');
    expect(fixOf('/admin/audit')).toContain('edit the file declaring /admin/audit');
    clearRoutes();
  });

  test('a route no file declares still gets its measured bytes and the next whole kb', () => {
    const findings = checkBudgets(
      manifestOf(route('/dash', { js: '10kb' })),
      stats({ path: '/dash', jsBytes: 40_960 }),
      [],
      () => undefined,
    );
    expect(findings[0]?.fix).toContain("the file declaring /dash — set budget: { js: '40kb' }");
    expect(findings[0]?.fix).toContain('// measured: 40960 B (x build --target static)');
  });

  test('a measured route inside its budget passes', () => {
    const findings = checkBudgets(
      manifestOf(route('/dash', { js: '10kb' })),
      stats({ path: '/dash', jsBytes: 1_000 }),
    );
    expect(findings).toEqual([]);
  });
});

describe('unit · measureJsBytes weighs the document, not the graph', () => {
  const out = processRoot(join(tmpdir(), 'x-budget-measure'));

  test('a page with no script ships no JS, measured rather than assumed', async () => {
    expect(await jsBytesOf('<html><body><h1>hi</h1></body></html>', out)).toBe(0);
  });

  test('an inline script counts its own bytes', async () => {
    expect(await jsBytesOf('<script>let a=1</script>', out)).toBe('let a=1'.length);
  });

  // The unit, pinned: RAW bytes on disk, never a compressed size. A 350 kB library that gzips to
  // 90 kB is 350 kB against the budget, because the number bounds what the browser executes. An
  // app read "compressed" into the docs and could not see why its island never fit (2026-09-05).
  test('a src is weighed at its raw size on disk, not what it would compress to', async () => {
    const compressible = 'var a=1;'.repeat(2_048); // 16 kB of one phrase — gzips to a few hundred
    await Bun.write(join(out, 'repeat.js'), compressible);
    expect(await jsBytesOf('<script src="/repeat.js"></script>', out)).toBe(compressible.length);
    expect(Bun.gzipSync(Buffer.from(compressible)).byteLength).toBeLessThan(
      compressible.length / 8,
    );
  });

  test('a src the artifact does not contain contributes nothing it cannot prove', async () => {
    expect(await jsBytesOf('<script src="/missing.js"></script>', out)).toBe(0);
  });

  test('a cross-origin script is not this build`s to weigh', async () => {
    expect(await jsBytesOf('<script src="https://cdn.test/a.js"></script>', out)).toBe(0);
  });

  test('a chunk on disk is weighed at its real size', async () => {
    const dir = join(out, `case-${Bun.hash('chunk').toString(16)}`);
    await Bun.write(join(dir, 'chunk.js'), 'console.log(1)');
    expect(await jsBytesOf('<script src="/chunk.js"></script>', dir)).toBe(14);
  });

  // The bug this guards: a document that makes the browser execute NOTHING failed its JS budget,
  // with a `fix:` telling the author to move an import that does not exist. `@ultimat3/seo` emits
  // `application/ld+json` for structured data and `@ultimat3/render` emits `application/json` for
  // island props — both are data the parser never runs.
  test('a JSON-typed script is data, so a page of only data ships zero JS', async () => {
    const document =
      '<script type="application/ld+json">{"@type":"Article","headline":"a long headline"}</script>' +
      '<script type="application/json" data-x-props="i1">{"title":"another long string"}</script>';
    expect(await jsBytesOf(document, out)).toBe(0);
  });

  // A real document writes the charset: `<script type="application/ld+json; charset=utf-8">` is
  // what a CMS and half the structured-data guides emit, and it does not END with `json` — so the
  // budget charged an SEO block as executable JS again, which is the bug the case above closes.
  test('a MIME parameter does not turn structured data back into code', async () => {
    const withCharset = '<script type="application/ld+json; charset=utf-8">{"a":1}</script>';
    expect(await jsBytesOf(withCharset, out)).toBe(0);
    expect(await jsBytesOf('<script type="application/json;charset=utf-8">1</script>', out)).toBe(
      0,
    );
    // And the parameter cannot make code data: the suffix test still decides, on the type alone.
    expect(
      await jsBytesOf('<script type="text/javascript; charset=utf-8">let a=1</script>', out),
    ).toBe(7);
  });

  // A URL the document names twice is ONE fetch, and `budget.js` is a byte budget — so it is
  // charged once, classic or module. The island half was already deduped through `booted`; the
  // `<script src>` half was not, so a document that named one chunk from two places — a page and
  // its layout, a preload beside the tag that uses it — was charged for it twice and could fail a
  // budget it clears. Two instances of one island are one module, and so are two tags with one src.
  //
  // Both forms are asserted because they differ in EXECUTION and not in bytes: a repeated classic
  // script runs once per element, a repeated module runs once per document. That difference is a
  // CPU cost and this gate weighs what the browser downloads, so the two must agree here — and a
  // test that only covered `type="module"` would leave the case the framework actually emits
  // (`sw-artifacts.ts`'s classic `<script src="/x-sw-register.js">`) unpinned.
  test.each([
    ['classic', '<script src="/twice.js"></script>'],
    ['module', '<script type="module" src="/twice.js"></script>'],
  ])('a %s script the document names twice is charged once', async (_kind, once) => {
    const dir = join(out, `case-${Bun.hash(`twice-${once}`).toString(16)}`);
    await Bun.write(join(dir, 'twice.js'), 'console.log(1)');
    expect(await jsBytesOf(once, dir)).toBe(14);
    expect(await jsBytesOf(`${once}${once}`, dir)).toBe(14);
    // And the entry list names it once, so `heaviestSource` cannot report a duplicate as the
    // heaviest thing on the page.
    expect((await measureDocumentJs(`${once}${once}`, dir)).entries).toEqual([
      { url: '/twice.js', bytes: 14 },
    ]);
  });

  // The two readers are one browser: a chunk reached by `<script src>` and the same URL named as an
  // island entry is still one module fetch.
  test('a src and a data-x-entry naming one url are one module', async () => {
    const dir = join(out, `case-${Bun.hash('both').toString(16)}`);
    await Bun.write(join(dir, 'both.js'), 'console.log(1)');
    const document = '<script src="/both.js"></script><div data-x-entry="/both.js"></div>';
    expect(await jsBytesOf(document, dir)).toBe(14);
  });

  test('the rule is the type ending in json, not the one literal type', async () => {
    expect(await jsBytesOf('<script type="importmap+json">{"a":1}</script>', out)).toBe(0);
    expect(await jsBytesOf('<script type="APPLICATION/LD+JSON"> {"a":1} </script>', out)).toBe(0);
    // A module is code, and so is a type nobody declared.
    expect(await jsBytesOf('<script type="module">let a=1</script>', out)).toBe(7);
    expect(await jsBytesOf('<script>let a=1</script>', out)).toBe(7);
  });
});

describe('unit · writeBuildStats is what makes X_BUDGET_UNMEASURED reachable', () => {
  test('round-trips through the path checkBudgets reads', async () => {
    const root = processRoot(
      join(tmpdir(), `x-budget-stats-${Bun.hash(import.meta.path).toString(16)}`),
    );
    const written = await writeBuildStats(root, { routes: [{ path: '/', jsBytes: 42 }] });
    expect(written).toEndWith(BUILD_STATS_FILE);
    expect(await readBuildStats(root)).toEqual({
      routes: [{ path: '/', jsBytes: 42 }],
      measuredBy: BUILD_STATS_RULES,
    });
  });

  // Stamped by the one writer, so `prerender.ts` and any other caller record the framework the
  // build measured: without it an upgrade alone never reads as `framework-changed`.
  test('records the installed @ultimat3 packages the build ran on', async () => {
    const root = processRoot(
      join(tmpdir(), `x-budget-framework-${Bun.hash(`${import.meta.path}fw`).toString(16)}`),
    );
    await Bun.write(
      join(root, 'node_modules', '@ultimat3', 'core', 'package.json'),
      JSON.stringify({ name: '@ultimat3/core', version: '32.0.1' }),
    );
    await writeBuildStats(root, { routes: [] });
    expect((await readBuildStats(root))?.frameworkVersions).toBe('@ultimat3/core@32.0.1');
  });

  // `examples/dummy` charged `/` 250 B for `/x-sw-register.js` — a script `FRAMEWORK_SCRIPTS`
  // exempts — because its `.x/build-stats.json` was written on 2026-09-05, before the exemption,
  // and the gate read yesterday's measurement as today's. A file the current rules did not write
  // is no measurement at all.
  test('a stats file an earlier measurement rule wrote is stale, never read as numbers', async () => {
    const root = processRoot(
      join(tmpdir(), `x-budget-stale-${Bun.hash(`${import.meta.path}stale`).toString(16)}`),
    );
    await Bun.write(
      join(root, BUILD_STATS_FILE),
      JSON.stringify({ routes: [{ path: '/', jsBytes: 250, heaviestChain: [SW_REGISTER_PATH] }] }),
    );
    const read = await readBuildStats(root);
    const findings = checkBudgets(manifestOf(route('/', { js: '0kb' })), read);

    expect(findings.map((finding) => finding.code)).toEqual(['X_BUDGET_UNMEASURED']);
    expect(findings[0]?.cause).toContain('earlier');
    expect(findings[0]?.fix).toContain('x build --target static');
  });

  test('a route the build never wrote stays unmeasured, so the gate reports it', async () => {
    const root = processRoot(
      join(tmpdir(), `x-budget-gap-${Bun.hash(`${import.meta.path}gap`).toString(16)}`),
    );
    await writeBuildStats(root, { routes: [{ path: '/', jsBytes: 0 }] });
    const measured = await readBuildStats(root);
    const findings = checkBudgets(
      manifestOf(route('/dash', { js: '40kb' })),
      measured ?? { routes: [] },
    );
    expect(findings.map((finding) => finding.code)).toEqual(['X_BUDGET_UNMEASURED']);
  });
});

describe('unit · an ABSENT stats file is every budget unmeasured, not nothing to weigh', () => {
  // The whole per-route half of the `budgets` step was skipped when `.x/build-stats.json` was
  // missing — and `.x/` is gitignored, so it had never run in CI or on either gated app while the
  // step printed a green line. The step now reads `(await readBuildStats(root)) ?? { routes: [] }`,
  // which is exactly the substitution asserted here.
  test('no stats file reports one finding per route that declares a budget', async () => {
    const root = processRoot(
      join(tmpdir(), `x-budget-absent-${Bun.hash(`${import.meta.path}none`).toString(16)}`),
    );
    expect(await readBuildStats(root)).toBeUndefined();
    const manifest = manifestOf(
      route('/', { js: '0kb' }),
      route('/dash', { js: '60kb' }),
      // A route declaring nothing is still skipped — the rule is "declared but unweighed".
      route('/about'),
    );
    // The step hands `checkBudgets` exactly this — the reader's answer, not a stand-in for it.
    // No route file declares these, so `at` is absent and the routes ride in `meta.route`: the
    // one-per-budgeted-route count is still exactly what the assertion below holds.
    const findings = checkBudgets(manifest, await readBuildStats(root));
    expect(findings.map((finding) => finding.meta?.['route'])).toEqual(['/', '/dash']);
    expect(findings.map((finding) => finding.at)).toEqual([undefined, undefined]);
    expect(new Set(findings.map((finding) => finding.code))).toEqual(
      new Set(['X_BUDGET_UNMEASURED']),
    );
    for (const finding of findings)
      expect(finding.fix).toBe('x build --target static --json && x verify --json');
  });

  test('an app that declares no budgets anywhere still passes with no stats file', () => {
    expect(checkBudgets(manifestOf(route('/'), route('/about')), undefined)).toEqual([]);
  });
});

/**
 * What `measureDocumentJs` charges, as data: the two exemption sets, and which tag kinds it treats as
 * code — probed through the measurer itself, so the JSON-type rule (`carriesJson`, unexported) is in
 * the fingerprint by what it DOES. Every input a charging decision reads.
 */
async function measurementRules(): Promise<string> {
  const probe = processRoot(
    join(tmpdir(), `x-budget-rules-${Bun.hash(import.meta.path).toString(16)}`),
  );
  const kinds = [
    '',
    ' type="module"',
    ' type="text/javascript"',
    ' type="application/json"',
    ' type="application/ld+json"',
    ' type="application/ld+json; charset=utf-8"',
    ' type="importmap"',
  ];
  const charged: string[] = [];
  for (const kind of kinds) {
    const measured = await measureDocumentJs(`<script${kind}>x</script>`, probe);
    if (measured.jsBytes > 0) charged.push(kind.trim() || '(none)');
  }
  // Which imports of an island entry are followed into the files they load (rules v3).
  await Bun.write(join(probe, 'islands/dep.js'), 'x');
  await Bun.write(join(probe, 'islands/lazy.js'), 'x');
  await Bun.write(join(probe, 'islands/e.js'), 'import"./dep.js";import("./lazy.js");');
  const followed = await measureDocumentJs('<div data-x-entry="/islands/e.js"></div>', probe);
  // Which spellings of a URL are one fetch, and which are another origin (rules v5).
  const spelled = await measureDocumentJs(
    '<script src="/islands/dep.js"></script><script src="/islands\\dep.js"></script>' +
      '<script src="/islands/./dep.js?v=1"></script><script src="//islands/dep.js"></script>',
    probe,
  );
  // What a served document's page boot makes unfetched (rules v5, #505).
  await Bun.write(join(probe, 'islands/live.js'), 'import("./realtime-r.js");');
  await Bun.write(join(probe, 'islands/realtime-r.js'), 'x');
  const booted = await measureDocumentJs(
    '<script src="/_x/page-boot/b.js"></script><div data-x-entry="/islands/live.js"></div>',
    probe,
    {
      served: new Map([['/_x/page-boot/b.js', 'x']]),
      boot: { prefix: '/_x/page-boot/', supplies: new Set(['/islands/realtime-r.js']) },
    },
  );
  // Which links are a fetch the document charges (rules v6, B4): a modulepreload, nothing else.
  const linked = await measureDocumentJs(
    '<link rel="modulepreload" href="/islands/dep.js"><link rel="preload" href="/islands/lazy.js">',
    probe,
  );
  return JSON.stringify({
    linked: linked.entries.map((entry) => entry.url),
    booted: booted.entries.map((entry) => entry.url),
    followed: followed.entries.map((entry) => entry.url).sort(),
    spelled: spelled.entries.map((entry) => entry.url),
    scripts: [...FRAMEWORK_SCRIPTS].sort(),
    inline: [...FRAMEWORK_INLINE_SCRIPTS].map((body) => Bun.hash(body).toString(16)).sort(),
    charged,
  });
}

// DX ledger #29: a stats file is only read when the rules that wrote it are the gate's own
// (`BUILD_STATS_RULES`). That number is worth nothing if the rules move and it does not — which is
// exactly how `examples/dummy` was charged 250 B for an exempted script. So the number is pinned
// to a fingerprint of the rules, and moving one without the other fails here.
describe('unit · BUILD_STATS_RULES moves with what the measurer charges', () => {
  test('the pinned version matches the fingerprint of the exemption sets and the charged kinds', async () => {
    const fingerprint = Bun.hash(await measurementRules()).toString(16);
    const pinned = { rules: BUILD_STATS_RULES, fingerprint };
    if (pinned.fingerprint !== RULES_PIN.fingerprint || pinned.rules !== RULES_PIN.rules) {
      expect.unreachable(
        `the measurement rules changed (fingerprint ${fingerprint}, rules v${String(BUILD_STATS_RULES)}) — bump BUILD_STATS_RULES in packages/cli/src/budgets.ts and re-pin RULES_PIN in this file to { rules: <new>, fingerprint: '${fingerprint}' }`,
      );
    }
    expect(pinned).toEqual(RULES_PIN);
  });
});
