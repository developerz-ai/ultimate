// A `site/` page that reads rows. It may import neither `app/` nor the database, and each rule used
// to print its own fix: `x g query … # then call it from <page>` wrote the query under `app/`, and
// importing it was the other rule's violation, whose fix deleted the import. One edge is one
// finding, and following its line leaves none.

import { describe, expect, test } from 'bun:test';
import type { SourceFile } from './app-boundaries';
import { appImportGraph, checkImportRules } from './app-boundaries';
import { withCutEdits } from './boundary-findings';

const file = (path: string, source: string): SourceFile => ({ path, source });

const PAGE = 'apps/web/site/tickets/page.tsx';
const REPO = file('apps/web/app/ticket/repo.ts', "import { db } from '@acme/db';");
const QUERY = file('apps/web/app/ticket/queries/open.ts', "import * as repo from '../repo';");

/** As the gate reports them: `appBoundaryFindings` runs every finding through the cut planner. */
const reported = (files: readonly SourceFile[]) =>
  withCutEdits(checkImportRules(files), appImportGraph(files));

describe('a site/ page that reads rows', () => {
  test("a slice's repo is one finding, with one fix that names both files to write", () => {
    const findings = reported([REPO, file(PAGE, "import { list } from '../../app/ticket/repo';")]);
    expect(findings.map((one) => [one.code, one.at])).toEqual([['X_BOUNDARY_SITE_TO_APP', PAGE]]);
    expect(findings[0]?.cause).toStartWith(`${PAGE} → apps/web/app/ticket/repo.ts`);
    expect(findings[0]?.fix).toBe(
      `edit ${PAGE} — import the read from './service' instead of apps/web/app/ticket/repo.ts: write it in apps/web/site/tickets/repo.ts over db from the app's packages/db, and export it from apps/web/site/tickets/service.ts; then: x verify --only boundaries`,
    );
  });

  // The other half of the loop: what an author who followed the old fix had on disk.
  test.each([
    ['a query', QUERY, '../../app/ticket/queries/open'],
    ['a live query', file('apps/web/app/ticket/live/open.ts', ''), '../../app/ticket/live/open'],
    ['a service', file('apps/web/app/ticket/service.ts', ''), '../../app/ticket/service'],
  ])('%s under app/ gets the same way out, never a bare "delete the import"', (_, target, from) => {
    const findings = reported([target, file(PAGE, `import { open } from '${from}';`)]);
    expect(findings.map((one) => one.code)).toEqual(['X_BOUNDARY_SITE_TO_APP']);
    expect(findings[0]?.fix).toContain('apps/web/site/tickets/service.ts');
    expect(findings[0]?.fix).not.toContain('x g ');
  });

  test('the database itself: the same line, and never a slice under app/', () => {
    const findings = reported([file(PAGE, "import { db } from '@acme/db';")]);
    expect(findings.map((one) => one.code)).toEqual(['X_BOUNDARY_ROUTE_TO_DB']);
    expect(findings[0]?.fix).toStartWith(`edit ${PAGE} — import the read from './service' instead`);
    expect(findings[0]?.fix).not.toContain('x g ');
  });

  test('its own repo beside it is one hop too few: the service is the hop', () => {
    const findings = reported([
      file('apps/web/site/tickets/repo.ts', "import { db } from '@acme/db';"),
      file(PAGE, "import { list } from './repo';"),
    ]);
    expect(findings.map((one) => one.code)).toEqual(['X_BOUNDARY_ROUTE_TO_DB']);
    expect(findings[0]?.fix).toContain('apps/web/site/tickets/service.ts');
  });

  test('following the line leaves nothing to report', () => {
    expect(
      reported([
        REPO,
        file('apps/web/site/tickets/repo.ts', "import { db } from '@acme/db';"),
        file('apps/web/site/tickets/service.ts', "import * as repo from './repo';"),
        file(PAGE, "import { openTickets } from './service';"),
      ]),
    ).toEqual([]);
  });

  test('a component under app/ keeps the cut: there is no read to move', () => {
    const findings = reported([
      file('apps/web/app/charts/chart.tsx', 'export const Chart = 1;'),
      file(PAGE, "import { Chart } from '../../app/charts/chart';"),
    ]);
    expect(findings.map((one) => one.fix)).toEqual([
      `delete the import of apps/web/app/charts/chart.tsx in ${PAGE}`,
    ]);
  });

  test('an app/ page is told what it always was', () => {
    const findings = reported([
      REPO,
      file('apps/web/app/shoplist/page.tsx', "import * as r from '../ticket/repo';"),
    ]);
    expect(findings[0]?.fix).toStartWith('x g query shoplist --feature ticket ');
  });
});
