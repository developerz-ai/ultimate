// `x g job` reads one fact from the app's disk before assuming the tenant-scoped shape: whether the
// feature's OWN `entity.ts` declares a real tenant column and its `repo.ts` actually exports
// `byId`. Measured in an adopter's `links` feature — no `orgId`, no `byId` in `repo.ts` — where
// the generated job called `repo.byId` and did not compile.

import { describe, expect, test } from 'bun:test';
// why: Bun has no API for a temporary directory or a symlink, and loading a generated file for
// real needs both — a sandbox on disk that borrows the workspace's installed packages.
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os'; // why: same — no Bun native answers the platform temp root.
import { join } from 'node:path'; // why: same — the sandbox's paths are joined, never concatenated.
import { INVOICE_ENTITY } from '../scaffold-fixture';
import { sandboxPath, workspaceRoot } from '../scaffold-typecheck-fixture';
import { cronJobFiles } from './generate-cron-job';
import { isTenantScopedSlice, jobFiles } from './job';
import { taskFiles } from './task';

const target = { surfaceDir: 'apps/web/app', feature: 'links' } as const;

/** That adopter's `links/entity.ts`, reduced to the shape that matters: no `tenant:` at all. */
const LINKS_ENTITY = `import { entity, text, uuid } from '@ultimat3/entity';

export const link = entity('links', {
  columns: { id: uuid().primaryKey(), url: text({ max: 2000 }) },
});

export type Link = typeof link.$row;
`;

/** The paired `repo.ts`: a single-tenant slice's shape — a raw-SQL `list`, and no `byId`, because
 * nothing in this feature reads by id yet. */
const LINKS_REPO = `import { db, sql } from '@ultimat3/db';
import type { Link } from './entity';

export async function list(limit = 50): Promise<readonly Link[]> {
  return db().query<Link>(sql\`select * from links order by url limit \${limit}\`);
}
`;

const sourceOf = (
  files: readonly { path: string; contents: unknown }[],
  suffix: string,
): string => {
  const file = files.find((each) => each.path.endsWith(suffix));
  if (file === undefined || typeof file.contents !== 'string')
    return expect.unreachable(`no ${suffix} was emitted`);
  return file.contents;
};

describe('unit · isTenantScopedSlice reads what the feature actually has', () => {
  test('no entity: not scoped — a job never invents the table it would read', () => {
    expect(isTenantScopedSlice(undefined, undefined)).toBe(false);
  });

  test('an entity with no tenant column at all is not scoped', () => {
    expect(isTenantScopedSlice(LINKS_ENTITY, LINKS_REPO)).toBe(false);
  });

  test("an entity declaring tenant: 'none' is not scoped", () => {
    const entity = LINKS_ENTITY.replace(
      'columns: { id: uuid().primaryKey(), url: text({ max: 2000 }) },',
      "tenant: 'none',\n  columns: { id: uuid().primaryKey(), url: text({ max: 2000 }) },",
    );
    expect(isTenantScopedSlice(entity, LINKS_REPO)).toBe(false);
  });

  test('a tenant-scoped entity whose repo never got byId is not scoped either', () => {
    const entity = LINKS_ENTITY.replace('columns: {', "tenant: 'orgId',\n  columns: {");
    expect(isTenantScopedSlice(entity, LINKS_REPO)).toBe(false);
  });

  test('a tenant-scoped entity whose repo reads by id is scoped', () => {
    const entity = `tenant: 'orgId'\n${LINKS_ENTITY}`;
    const repo = 'export async function byId(id: string) {}\n';
    expect(isTenantScopedSlice(entity, repo)).toBe(true);
  });

  test('a comment mentioning tenant does not count — only a real declaration does', () => {
    const entity = `// tenant: 'orgId' is what a scoped entity would say\n${LINKS_ENTITY}`;
    expect(isTenantScopedSlice(entity, LINKS_REPO)).toBe(false);
  });
});

describe('unit · x g job emits the tenant-scoped shape only where the slice earns it', () => {
  test('a feature whose entity is tenant-scoped gets the tenant-scoped job', () => {
    const files = jobFiles('sweep-invoices', {
      surfaceDir: 'apps/web/app',
      feature: 'invoice',
      sliceEntity: INVOICE_ENTITY,
    });
    const source = sourceOf(files, 'jobs/sweep-invoices.ts');
    expect(source).toContain('input: t.object({ id: t.uuid, orgId: t.uuid })');
    expect(source).toContain('tenant: (input) => input.orgId');
    expect(source).toContain('repo.byId(input.id)');
    // The work is the author's: a read whose rows were dropped completed, and did nothing.
    expect(source).not.toContain('repo.list(');
  });

  test('a feature with no tenant column gets the neutral job — no repo, no orgId', () => {
    const files = jobFiles('purge-orphans', {
      ...target,
      sliceEntity: LINKS_ENTITY,
      sliceRepo: LINKS_REPO,
    });
    const source = sourceOf(files, 'jobs/purge-orphans.ts');
    expect(source).not.toContain("'../repo'");
    expect(source).not.toContain("'../entity'");
    // A comment names the tenant-scoped shape's own field, by way of explanation — only the
    // executable lines matter here.
    expect(source).not.toContain('input.orgId');
    expect(source).not.toContain('row.orgId');
    expect(source).toContain("tenant: 'none'");
    expect(source).toContain('input: t.object({ id: t.uuid })');
    // No entity.ts/repo.ts foundation forced onto a slice this job cannot read through anyway.
    expect(files.some((file) => file.path.endsWith('links/entity.ts'))).toBe(false);
    expect(files.some((file) => file.path.endsWith('links/repo.ts'))).toBe(false);
  });

  test('the neutral job test declares no orgId and reads tenantFor as undefined', () => {
    const files = jobFiles('purge-orphans', {
      ...target,
      sliceEntity: LINKS_ENTITY,
      sliceRepo: LINKS_REPO,
    });
    const test = sourceOf(files, 'jobs/purge-orphans.job.test.ts');
    expect(test).not.toContain('orgId');
    expect(test).toContain('toBeUndefined()');
  });
});

describe('unit · x g task fires its job for the occurrence, never for a placeholder', () => {
  const slices = [
    { ...target, sliceEntity: LINKS_ENTITY, sliceRepo: LINKS_REPO },
    { surfaceDir: 'apps/web/app', feature: 'invoice', sliceEntity: INVOICE_ENTITY },
    target,
  ] as const;

  // `{ id: '0000…0001', orgId: '0000…0002' }`: a row nothing holds, so every tick loaded nothing,
  // answered `skipped: true` and completed, in a green gate.
  test('the payload is the occurrence, in whatever slice it lands', () => {
    for (const slice of slices) {
      const files = taskFiles('nightly-sweep', slice);
      const source = sourceOf(files, 'tasks/nightly-sweep.ts');
      expect(source).toContain('const at = new Date(occurrenceMs).toISOString();');
      expect(source).toContain('return [[nightlySweepJob, { at }]];');
      const job = sourceOf(files, 'jobs/nightly-sweep-job.ts');
      expect(job).toContain('input: t.object({ at: t.string })');
      expect(job).toContain("tenant: 'none'");
      for (const file of files) expect(String(file.contents)).not.toContain('0000-4000-8000');
      // A schedule reads no slice, so it lays none under an app that has none.
      expect(files.some((file) => /\/(entity|repo|policy)\.ts$/.test(file.path))).toBe(false);
    }
  });
});

describe('unit · a generated body nobody wrote refuses by name', () => {
  test('the throw names the file to edit, in every job generator', () => {
    const bodies = [
      ...jobFiles('purge-orphans', target),
      ...taskFiles('nightly', target),
      ...cronJobFiles('digest', target),
    ].filter((file) => /\/jobs\/[a-z-]+\.ts$/.test(file.path));
    expect(bodies.map((file) => file.path)).toEqual([
      'apps/web/app/links/jobs/purge-orphans.ts',
      'apps/web/app/links/jobs/nightly-job.ts',
      'apps/web/app/links/jobs/digest.ts',
    ]);
    for (const file of bodies) {
      expect(String(file.contents)).toContain('throw new NotImplementedError({');
      expect(String(file.contents)).toContain(`edit ${file.path} — replace this throw`);
    }
    // `x exercise` runs every job: one with no body is declared off by the name the app knows it by.
    expect(bodies.map((file) => ('exercise' in file ? file.exercise?.name : undefined))).toEqual([
      'purgeOrphans',
      'nightlyJob',
      'digest',
    ]);
  });
});

describe('unit · the generated neutral job loads for real', () => {
  test('purge-orphans.ts imports and runs against a real driver', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'x-job-'));
    try {
      symlinkSync(
        join(workspaceRoot(), 'packages', 'cli', 'node_modules'),
        join(dir, 'node_modules'),
        'dir',
      );
      const files = jobFiles('purge-orphans', {
        ...target,
        sliceEntity: LINKS_ENTITY,
        sliceRepo: LINKS_REPO,
      });
      for (const file of files) {
        if (typeof file.contents === 'string') {
          await Bun.write(sandboxPath(dir, file.path), file.contents);
        }
      }
      const loaded = (await import(
        sandboxPath(dir, 'apps/web/app/links/jobs/purge-orphans.ts')
      )) as {
        readonly purgeOrphans: {
          readonly kind: string;
          readonly tenantFor: (i: unknown) => unknown;
        };
      };
      expect(loaded.purgeOrphans.kind).toBe('job');
      expect(loaded.purgeOrphans.tenantFor({ id: 'x' })).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('unit · the job body test stores a row only in a slice whose row it can spell', () => {
  const unitOf = (files: ReturnType<typeof jobFiles>, name: string): string =>
    sourceOf(files, `jobs/${name}.test.ts`);

  test('the scaffold entity, no repo on disk: both branches, the stored row included', () => {
    const files = jobFiles('sweep-invoices', {
      surfaceDir: 'apps/web/app',
      feature: 'invoice',
      sliceEntity: INVOICE_ENTITY,
      dbModule: '@acme/db',
    });
    const unit = unitOf(files, 'sweep-invoices');
    // The refusal branch first, then the row the job reads — stored through the slice's own repo.
    expect(unit).toContain('an id nothing holds');
    expect(unit).toContain('a stored row is loaded');
    expect(unit.indexOf('an id nothing holds')).toBeLessThan(
      unit.indexOf('a stored row is loaded'),
    );
    expect(unit).toContain('repo.insert(draft)');
    expect(unit).toContain("import { driver } from '@acme/db';");
    expect(unit).toContain('driver.reset?.();');
  });

  test('a tenant-scoped slice an author reshaped: the refusal branch only, and no store to reset', () => {
    const reshaped = INVOICE_ENTITY.replace('title: text(', 'subject: text(');
    expect(reshaped).not.toBe(INVOICE_ENTITY);
    const unit = unitOf(
      jobFiles('sweep-invoices', {
        surfaceDir: 'apps/web/app',
        feature: 'invoice',
        sliceEntity: reshaped,
      }),
      'sweep-invoices',
    );
    expect(unit).toContain('an id nothing holds');
    expect(unit).not.toContain('repo.insert');
    expect(unit).not.toContain('driver');
  });

  test('a repo on disk that lost insert is not stored into either', () => {
    const repo = 'export async function byId() {}\nexport async function list() {}\n';
    const unit = unitOf(
      jobFiles('sweep-invoices', {
        surfaceDir: 'apps/web/app',
        feature: 'invoice',
        sliceEntity: INVOICE_ENTITY,
        sliceRepo: repo,
      }),
      'sweep-invoices',
    );
    expect(unit).not.toContain('repo.insert');
  });

  test('the neutral job runs its one step, with no org anywhere in the test', () => {
    const unit = unitOf(jobFiles('purge-orphans', target), 'purge-orphans');
    expect(unit).toContain('await runJobs(purgeOrphans, { id })');
    expect(unit).toContain("toEqual(['process'])");
    expect(unit).toContain("toBe('X_NOT_IMPLEMENTED')");
    expect(unit).not.toContain('orgId');
  });
});
