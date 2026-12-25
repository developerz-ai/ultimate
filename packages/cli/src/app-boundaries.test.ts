import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { rm } from 'node:fs/promises'; // why: Bun has no recursive remove, only a per-file delete.
// why: Bun exposes no tmpdir(); a fixture lives outside the checkout, where a parallel worker
// globbing the tree cannot meet it half-deleted.
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive; Bun.file and import() take one already joined.
import { join } from 'node:path';
import { SURFACES } from '@ultimat3/core';
import type { SourceFile } from './app-boundaries';
import {
  appImportGraph,
  BOUNDARY_CODES,
  boundaryCodeOf,
  checkImportRules,
  readAppSources,
  relativeSpecifier,
  resolveSpecifier,
} from './app-boundaries';
import { appBoundaryFindings } from './boundary-findings';
import { scaffoldFixture } from './scaffold-fixture';

const file = (path: string, source: string): SourceFile => ({ path, source });

describe('unit · app boundaries', () => {
  test('site/ importing app/ is a build error, not a warning', () => {
    const findings = checkImportRules([
      file('apps/web/site/pricing/page.tsx', "import { Chart } from '../../app/charts';"),
    ]);
    expect(findings.map((finding) => finding.code)).toEqual(['X_BOUNDARY_SITE_TO_APP']);
    expect(findings[0]?.at).toBe('apps/web/site/pricing/page.tsx');
    expect(findings[0]?.fix.length).toBeGreaterThan(0);
  });

  test('shared/ is a leaf: it may not import a surface', () => {
    const findings = checkImportRules([
      file('apps/web/shared/ui/button.tsx', "import { useSession } from '../../app/session';"),
    ]);
    expect(findings[0]?.code).toBe('X_BOUNDARY_SHARED_LEAF');
  });

  // An installer on a package's `./adapter` subpath is the boot's: an app module calling one races
  // it (`X_RUNTIME_DRIVER_SPLIT`). The one way to swap a backend is `runtime.ts`, outside surfaces.
  test('a runtime import of an ./adapter subpath is refused; a type import and the barrel are not', () => {
    const runtime = checkImportRules([
      file(
        'apps/web/app/jobs/setup.ts',
        "import { installJobDriver } from '@ultimat3/jobs/adapter';\ninstallJobDriver(x);",
      ),
    ]);
    expect(runtime.map((finding) => finding.code)).toEqual(['X_BOUNDARY_ADAPTER_IMPORT']);
    expect(runtime[0]?.at).toBe('apps/web/app/jobs/setup.ts');
    expect(runtime[0]?.fix).toStartWith('export const runtime = { jobs: yourDriver }');
    expect(runtime[0]?.fix).toContain('apps/web/app/jobs/setup.ts');
    expect(
      checkImportRules([
        file('apps/web/shared/ai.ts', "import type { Gateway } from '@ultimat3/ai/adapter';"),
      ]),
    ).toEqual([]);
    expect(
      checkImportRules([
        file('apps/web/api/index.ts', "import { systemClock } from '@ultimat3/core';"),
      ]),
    ).toEqual([]);
  });

  test('app/ may import api/ types but not api/ values', () => {
    const typeOnly = checkImportRules([
      file('apps/web/app/orders/page.tsx', "import type { Order } from '../../api/orders';"),
    ]);
    expect(typeOnly).toEqual([]);
    const runtime = checkImportRules([
      file('apps/web/app/orders/page.tsx', "import { placeOrder } from '../../api/orders';"),
    ]);
    expect(runtime[0]?.code).toBe('X_BOUNDARY_APP_TO_API');
  });

  test('a route may not touch the database', () => {
    const findings = checkImportRules([
      file('apps/web/app/orders/page.tsx', "import { db } from '@acme/db';"),
    ]);
    expect(findings[0]?.code).toBe('X_BOUNDARY_ROUTE_TO_DB');
    // Every fix is a line a caller can paste: a command first, the rest behind a `#`. What it is
    // for each app is run to green in `app-boundaries-route-db.test.ts`.
    expect(findings[0]?.fix).toStartWith('x g entity order ');
  });

  // A slice's `repo.ts` is the typed handle one hop away: a page reading it skips the query that
  // carries the read's policy, its bound and its cache tag, so `dashboard:read` alone showed every
  // post. Same rule, same code: the database by another name.
  test('a route may not import a repo either, resolved or not', () => {
    const repo = file('apps/web/app/post/repo.ts', "import { db } from '@acme/db';");
    // `.js`/`.mjs`/`.cjs` too: TypeScript's NodeNext spelling of an import of `repo.ts` is
    // `./repo.js`, and the rule saw straight past it.
    for (const specifier of [
      '../post/repo',
      './repo',
      '../post/repo.ts',
      '@acme/web/post/repo',
      '../post/repo.js',
      '../post/repo.mjs',
      '../post/repo.cjs',
      '../post/repo/index.js',
      // A repo split at the file ceiling (`repo-window.ts`) is still the handle one hop away.
      '../post/repo-window',
      './repo-window.ts',
      '../post/repo-window.js',
    ]) {
      const page = file('apps/web/app/dashboard/page.tsx', `import * as r from '${specifier}';`);
      const codes = checkImportRules([repo, page])
        .filter((finding) => finding.at === page.path)
        .map((finding) => finding.code);
      expect({ specifier, codes }).toEqual({ specifier, codes: ['X_BOUNDARY_ROUTE_TO_DB'] });
    }
  });

  // `x g query shoplist` for a route reading `../post/repo`: 14 files, a new entity, a `shoplists`
  // table. The import already said where the read belongs.
  test('a route reading a slice is told to write the query in that slice', () => {
    const fixOf = (route: string, specifier: string): string | undefined =>
      checkImportRules([file(route, `import * as r from '${specifier}';`)]).find(
        (finding) => finding.code === 'X_BOUNDARY_ROUTE_TO_DB',
      )?.fix;
    expect(fixOf('apps/web/app/shoplist/page.tsx', '../post/repo')).toBe(
      'x g query shoplist --feature post   # then call it from apps/web/app/shoplist/page.tsx',
    );
    // Named for the slice, the query would collide with the entity's own import.
    expect(fixOf('apps/web/app/post/page.tsx', './repo')).toStartWith(
      'x g query post-read --feature post ',
    );
    expect(fixOf('apps/web/app/posts/page.tsx', '../post/repo')).toStartWith(
      'x g query post-read --feature post ',
    );
    expect(fixOf('apps/web/app/page.tsx', './post/repo')).toStartWith(
      'x g query post-read --feature post ',
    );
    expect(fixOf('apps/web/app/shop/page.tsx', '../po; id/repo')).toStartWith(
      "x g query shop --feature 'po; id' ",
    );
  });

  test('a repo-like name is not a repo, and a service or query may still read one', () => {
    for (const specifier of [
      '../post/report',
      '../post/repository',
      '../repos/list',
      '../post/repo.json',
      '../post/repo-window.json',
      '../post/repo-',
    ]) {
      const page = file('apps/web/app/dashboard/page.tsx', `import * as r from '${specifier}';`);
      expect({ specifier, findings: checkImportRules([page]) }).toEqual({
        specifier,
        findings: [],
      });
    }
    const readers = ['service.ts', 'live/post-list.ts', 'jobs/reindex.ts'].map((name) =>
      file(`apps/web/app/post/${name}`, "import * as repo from '../post/repo';"),
    );
    expect(checkImportRules(readers)).toEqual([]);
  });

  // The scaffold is the first app every author reads: a page of its own reaching past a query is
  // the pattern copied into every slice after it.
  test('nothing `x new --example` and the generators write reads a repo from a route', () => {
    // The files `readAppSources` would read off the scaffolded tree.
    const appSource = new Bun.Glob('apps/*/{site,app,api,shared}/**/*.{ts,tsx}');
    const sources = scaffoldFixture().flatMap((generated) =>
      typeof generated.contents === 'string' &&
      appSource.match(generated.path) &&
      !generated.path.includes('.test.')
        ? [file(generated.path, generated.contents)]
        : [],
    );
    const routeToDb = checkImportRules(sources).filter(
      (finding) => finding.code === 'X_BOUNDARY_ROUTE_TO_DB',
    );
    expect(routeToDb.map((finding) => finding.at)).toEqual([]);
  });

  test('a service may not know about HTTP', () => {
    const findings = checkImportRules([
      file('apps/web/app/orders/service.ts', "import { request } from '@ultimat3/http';"),
    ]);
    expect(findings[0]?.code).toBe('X_BOUNDARY_SERVICE_TO_HTTP');
    expect(findings[0]?.fix).toStartWith('x g action orders');
  });

  // `node:http` and `node:https` are the same import one runtime along — a service that reaches
  // for either knows about requests, and a job cannot reuse it. The rule matched `http` only after
  // a `/` or at the start, and `node:http` has a colon there, so the one spelling that needs no
  // dependency at all was the one it could not see.
  test('the node builtins are HTTP too, colon and all', () => {
    for (const specifier of ['node:http', 'node:https']) {
      const findings = checkImportRules([
        file('apps/web/app/orders/service.ts', `import { get } from '${specifier}';`),
      ]);
      expect([specifier, findings[0]?.code]).toEqual([specifier, 'X_BOUNDARY_SERVICE_TO_HTTP']);
    }
  });

  // And the other direction, which is what keeps the rule usable: a name that merely CONTAINS the
  // three letters is not an HTTP import.
  test('a specifier that only reads like http is left alone', () => {
    for (const specifier of ['node:http2-fake', '@ultimat3/https-client', './httpish']) {
      expect(
        checkImportRules([
          file('apps/web/app/orders/service.ts', `import { get } from '${specifier}';`),
        ]),
      ).toEqual([]);
    }
  });

  // The fix line that generated the wrong thing. `subjectOf` read the directory above the file, so
  // a surface-ROOT route made the SURFACE the resource: `x g query site` — a line that runs, writes
  // seven files and adds a `sites` table, for a landing page whose only fault is one import.
  // Measured on the unfixed helper: `x g query site   # then call it from the route`.
  test('a surface-root route asks for a name — it never proposes the surface as a resource', () => {
    const findings = checkImportRules([
      file('apps/web/app/page.tsx', "import { db } from '@acme/db';"),
    ]);
    expect(findings[0]?.code).toBe('X_BOUNDARY_ROUTE_TO_DB');
    expect(findings[0]?.fix).toBe(
      'x g resource <name>   # then call it from apps/web/app/page.tsx',
    );
    for (const surface of SURFACES) {
      expect(findings[0]?.fix).not.toContain(`x g resource ${surface} `);
    }
  });

  // The same helper backs the service rule, so it carries the same hole and the same test.
  test('a surface-root service asks for a name too, and names the file it belongs to', () => {
    const findings = checkImportRules([
      file('apps/web/app/service.ts', "import { request } from '@ultimat3/http';"),
    ]);
    expect(findings[0]?.code).toBe('X_BOUNDARY_SERVICE_TO_HTTP');
    expect(findings[0]?.fix).toStartWith('x g action <name>   #');
    expect(findings[0]?.fix).toContain('apps/web/app/service.ts');
    for (const surface of SURFACES)
      expect(findings[0]?.fix).not.toContain(`x g action ${surface} `);
  });

  // Every surface, not just the two above: `api` and `shared` reach these rules through the same
  // globs, and a set that excluded one would leave a third `x g query api` shipping.
  test('no surface name is ever the resource, on any of the four', () => {
    for (const surface of SURFACES) {
      const path = `apps/web/${surface}/page.tsx`;
      const findings = checkImportRules([file(path, "import { db } from '@acme/db';")]);
      // `site/` may import no slice, so a generated one is no fix there (`…-site-read.test.ts`).
      expect(findings[0]?.fix).toStartWith(
        surface === 'site'
          ? `edit ${path} — import the read from './service'`
          : `x g resource <name>   # then call it from ${path}`,
      );
    }
  });

  test('a legal import graph produces no findings', () => {
    expect(
      checkImportRules([
        file('apps/web/site/page.tsx', "import { Button } from '../shared/ui/button';"),
        file('apps/web/app/orders/repo.ts', "import { db } from '@acme/db';"),
      ]),
    ).toEqual([]);
  });

  // The upgrade over the CLI's own former check: the import that costs you is two hops away
  // from the file anyone reviewed, and a direct-imports-only walk finds nothing.
  test('a transitive site/ -> shared/ -> app/ chain is caught, and the chain is named', () => {
    const findings = checkImportRules([
      file('apps/web/site/pricing.tsx', "import { Price } from '../shared/price';"),
      file('apps/web/shared/price.ts', "import { rate } from '../app/rates';"),
      file('apps/web/app/rates.ts', 'export const rate = 1;'),
    ]);
    const codes = findings.map((finding) => finding.code);
    expect(codes).toContain('X_BOUNDARY_SITE_TO_APP');
    expect(codes).toContain('X_BOUNDARY_SHARED_LEAF');
    const chained = findings.find((finding) => finding.code === 'X_BOUNDARY_SITE_TO_APP');
    expect(chained?.cause).toContain('apps/web/site/pricing.tsx');
    expect(chained?.cause).toContain('apps/web/app/rates.ts');
    expect(chained?.at).toBe('apps/web/shared/price.ts');
  });

  test('every surface rule maps to a declared boundary code, and the findings use that map', () => {
    expect(boundaryCodeOf('site-imports-app')).toBe('X_BOUNDARY_SITE_TO_APP');
    expect(boundaryCodeOf('shared-is-a-leaf')).toBe('X_BOUNDARY_SHARED_LEAF');
    expect(boundaryCodeOf('app-imports-api-at-runtime')).toBe('X_BOUNDARY_APP_TO_API');
    for (const rule of [
      'site-imports-app',
      'shared-is-a-leaf',
      'app-imports-api-at-runtime',
    ] as const) {
      expect(BOUNDARY_CODES).toContain(boundaryCodeOf(rule));
    }
    const findings = checkImportRules([
      file('apps/web/site/pricing/page.tsx', "import { Chart } from '../../app/charts';"),
    ]);
    expect(findings[0]?.code).toBe(boundaryCodeOf('site-imports-app'));
  });

  test('a specifier resolves onto the graph key it names, extension and all', () => {
    const keys = new Set(['apps/web/shared/price.ts', 'apps/web/shared/ui/index.tsx']);
    expect(resolveSpecifier('apps/web/site/page.tsx', '../shared/price', keys)).toBe(
      'apps/web/shared/price.ts',
    );
    expect(resolveSpecifier('apps/web/site/page.tsx', '../shared/ui', keys)).toBe(
      'apps/web/shared/ui/index.tsx',
    );
    expect(resolveSpecifier('apps/web/site/page.tsx', '@ultimat3/http', keys)).toBe(
      '@ultimat3/http',
    );
  });

  test('relativeSpecifier writes the specifier that reaches a target from the file itself', () => {
    expect(relativeSpecifier('apps/web/app/dashboard.tsx', 'apps/web/app/panel.tsx')).toBe(
      './panel',
    );
    expect(relativeSpecifier('apps/web/app/deep/report.tsx', 'apps/web/app/panel.tsx')).toBe(
      '../panel',
    );
    expect(relativeSpecifier('apps/web/shared/outer.ts', 'apps/web/app/inner.ts')).toBe(
      '../app/inner',
    );
  });

  test('relativeSpecifier writes a POSIX specifier from Windows-spelt paths — x fix never writes a backslash', () => {
    expect(relativeSpecifier('apps\\web\\site\\pricing.tsx', 'apps\\web\\shared\\ui.ts')).toBe(
      '../shared/ui',
    );
    expect(relativeSpecifier('apps\\web\\app\\a.tsx', 'apps/web/app/b.tsx')).toBe('./b');
  });

  test('relativeSpecifier round-trips through resolveSpecifier — it is the same map, backwards', () => {
    const keys = new Set([
      'apps/web/app/panel.tsx',
      'apps/web/shared/ui/index.tsx',
      'apps/web/site/page.tsx',
    ]);
    for (const from of keys) {
      for (const target of keys) {
        if (from === target) continue;
        expect(resolveSpecifier(from, relativeSpecifier(from, target), keys)).toBe(target);
      }
    }
  });
});

describe('unit · readAppSources / appImportGraph', () => {
  const root = join(tmpdir(), `x-app-boundaries-${process.pid}`);

  beforeAll(async () => {
    await rm(root, { recursive: true, force: true });
    await Bun.write(
      join(root, 'apps/web/site/page.tsx'),
      "import { Button } from '../shared/ui/button';\n",
    );
    await Bun.write(
      join(root, 'apps/web/shared/ui/button.tsx'),
      'export const Button = () => null;\n',
    );
    await Bun.write(join(root, 'apps/web/app/orders/repo.ts'), "import { db } from '@acme/db';\n");
    // A test file living under a surface must never be treated as app source.
    await Bun.write(
      join(root, 'apps/web/app/orders/repo.test.ts'),
      "import { repo } from './repo';\n",
    );
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  test('readAppSources reads every surface file and skips *.test.ts', async () => {
    const files = await readAppSources(root);
    const paths = files.map((entry) => entry.path).sort();
    expect(paths).toEqual([
      'apps/web/app/orders/repo.ts',
      'apps/web/shared/ui/button.tsx',
      'apps/web/site/page.tsx',
    ]);
    const page = files.find((entry) => entry.path === 'apps/web/site/page.tsx');
    expect(page?.source).toContain('shared/ui/button');
  });

  test('appImportGraph resolves specifiers onto the files readAppSources returned', async () => {
    const graph = appImportGraph(await readAppSources(root));
    expect(graph.get('apps/web/site/page.tsx')?.map((ref) => ref.file)).toEqual([
      'apps/web/shared/ui/button.tsx',
    ]);
    expect(graph.get('apps/web/app/orders/repo.ts')?.map((ref) => ref.file)).toEqual(['@acme/db']);
  });

  test('the gate step reads once: its findings are the import rules over that one read', async () => {
    // The step rewrites a surface finding's `fix` into the concrete cut; what was found is the same.
    const found = (findings: readonly { code: string; at?: string; cause: string }[]) =>
      findings.map(({ code, at, cause }) => ({ code, at, cause }));
    const onDisk = await readAppSources(root);
    expect(found(await appBoundaryFindings(root))).toEqual(found(checkImportRules(onDisk)));
    // Handed the files, it reads nothing: a violation that exists only in the handed set is found.
    const bad = { path: 'apps/web/site/bad.tsx', source: "import '../app/orders/repo';\n" };
    const rules = checkImportRules([...onDisk, bad]);
    expect(rules.map((finding) => finding.code)).toContain('X_BOUNDARY_SITE_TO_APP');
    expect(found(await appBoundaryFindings(root, [...onDisk, bad]))).toEqual(found(rules));
  });
});
