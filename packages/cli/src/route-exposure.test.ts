// A page that opened — its gate gone or loosened, or a private page a shared cache may keep — is
// said by `contract-diff` and fails nothing. What is held here is that it cannot be missed: a green
// step's `warnings` print as a count on the terminal and are dropped from CI's summary, so the
// exposure rides as a finding on the green step, and every page is a line of `warnings`.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { Manifest } from '@ultimat3/manifest';
import { buildManifest, MANIFEST_FILENAME } from '@ultimat3/manifest';
import type { RouteDefinition } from '@ultimat3/render';
import { clearRoutes, defineRoute, registerMountedRoutes, registerRoute } from '@ultimat3/render';
import type { TempTree } from '@ultimat3/testing';
import { tempTree } from '@ultimat3/testing';
import { routeFacts, writeAppManifest } from './app-manifest';
import type { Runner } from './exec';
import { renderHuman, renderJson } from './output';
import { contractDiffOutcome } from './verify-contract-diff';
import { mergeParts } from './verify-merge';

const CODE = 'X_ROUTE_EXPOSED';
const WRAPPER = 'apps/web/app/member-route.ts';
const pageOf = (name: string): string => `apps/web/app/${name}/page.tsx`;
const meta = () => ({ title: 'Members', description: 'who is in the org' });

let tree: TempTree;
beforeEach(() => {
  clearRoutes();
  tree = tempTree('x-route-exposure-');
});
afterEach(async () => {
  clearRoutes();
  await tree.dispose();
});

/** No git: the file on disk is the published contract (`committedAppManifest`). */
const noGit: Runner = () => Promise.reject(new Error('no git here'));

const register = (names: readonly string[], route: Partial<RouteDefinition>): void => {
  clearRoutes();
  for (const name of names) {
    registerRoute({
      file: pageOf(name),
      config: defineRoute({ render: 'ssr', offline: 'network-only', meta, ...route }),
    });
  }
};

const built = (version = '1.4.2'): Manifest =>
  buildManifest({ app: { name: 'fixture', version }, routes: routeFacts() });

/** The page files, each built by one wrapper that holds the guard. */
const writeSources = async (names: readonly string[]): Promise<void> => {
  await Bun.write(
    `${tree.path}/${WRAPPER}`,
    `import { defineRoute } from '@ultimat3/render';\nexport const memberRoute = (route: Input) =>\n  defineRoute({ ...route, render: 'ssr', offline: 'network-only' });\n`,
  );
  for (const name of names) {
    await Bun.write(
      `${tree.path}/${pageOf(name)}`,
      `import { memberRoute } from '../member-route';\nexport const config = memberRoute({ meta });\n`,
    );
  }
};

const gated = { policy: { permission: 'org:read' } } as const;

/** `names` published behind the gate, then built again as `now`. */
const opened = async (
  names: readonly string[],
  now: Partial<RouteDefinition> = {},
  was: Partial<RouteDefinition> = gated,
) => {
  await writeSources(names);
  register(names, was);
  await writeAppManifest(tree.path, built());
  register(names, now);
  return contractDiffOutcome(tree.path, noGit, built());
};

describe('unit · contract-diff says a page opened', () => {
  test('green, with the page, both rules, the files it is built in, and the guard to put back', async () => {
    const outcome = await opened(['members']);
    expect(outcome.ok).toBe(true);
    expect(outcome.findings).toEqual([
      {
        code: CODE,
        cause: `gate removed, org:read -> public: everyone is served /members (${pageOf('members')} + ${WRAPPER})`,
        fix: `policy: { permission: 'org:read' }   // put it back in ${pageOf('members')} or ${WRAPPER}. Only if the change is meant: x manifest, then commit ${MANIFEST_FILENAME}`,
        docs: expect.stringContaining(CODE),
        at: pageOf('members'),
      },
    ]);
  });

  test('one edit that opened many pages is one finding at the file they share, and a line each', async () => {
    const names = ['a', 'b', 'c', 'd', 'e'];
    const { findings, warnings } = await opened(names);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.at).toBe(WRAPPER);
    expect(findings[0]?.cause).toContain('/a (');
    expect(findings[0]?.cause).toEndWith('and 2 more pages (--json lists every one)');
    expect(findings[0]?.fix).toContain(`put it back in ${WRAPPER}.`);
    expect(warnings).toHaveLength(5);
    for (const [index, name] of names.entries()) {
      expect(warnings?.[index]).toStartWith(`${CODE} gate removed, org:read -> public:`);
      expect(warnings?.[index]).toContain(`/${name} (${pageOf(name)}`);
      expect(warnings?.[index]).toContain(' — fix: policy: ');
    }
  });

  test('a private page a shared cache may keep names the cache to put back', async () => {
    const [finding] = (await opened(['members'], {}, { cache: 'no-store' })).findings;
    expect(finding?.cause).toStartWith(
      "cache no-store -> shared: a CDN may keep one visitor's page and answer others with it, on /members (",
    );
    expect(finding?.fix).toStartWith("cache: 'no-store'   // put it back in ");
    const own = { mode: 'private', maxAgeSeconds: 60 } as const;
    const [kept] = (await opened(['members'], {}, { cache: own })).findings;
    expect(kept?.fix).toStartWith("cache: { mode: 'private' }   // put it back in ");
  });

  test('a mounted page names the call that mounts it, and has no file to open', async () => {
    const mount = (permissions: readonly string[]): void => {
      clearRoutes();
      registerMountedRoutes(
        { key: '/admin', by: 'defineAdmin', file: '@ultimat3/admin', surface: 'app' },
        [
          {
            path: '/admin/posts',
            permissions,
            config: defineRoute({
              render: 'ssr',
              offline: 'network-only',
              policy: { permission: 'admin:read' },
              meta,
            }),
          },
        ],
      );
    };
    mount(['admin:read', 'posts:read']);
    await writeAppManifest(tree.path, built());
    mount(['admin:read']);
    const [finding] = (await contractDiffOutcome(tree.path, noGit, built())).findings;
    expect(finding?.cause).toBe(
      'gate loosened, admin:read + posts:read -> admin:read: visitors without posts:read are served /admin/posts (defineAdmin())',
    );
    expect(finding?.fix).toStartWith(
      "x routes --json   # defineAdmin() mounts it: put back the permissions 'admin:read', 'posts:read'.",
    );
    expect(finding).not.toHaveProperty('at');
  });

  test('another permission says who it lets in, and leaves the step green: it may be a rename', async () => {
    const other = await opened(['members'], { policy: { permission: 'org:write' } });
    expect(other.ok).toBe(true);
    expect(other.findings.map((one) => one.code)).toEqual([CODE]);
    expect(other.findings[0]?.cause).toStartWith(
      'permission changed, org:read -> org:write: visitors with org:write and without org:read are served /members (',
    );
    expect(other.findings[0]?.fix).toStartWith(
      "policy: { permission: 'org:read' }   // put it back in ",
    );
    expect(other.findings[0]?.fix).toContain('Only if the change is meant: x manifest');
  });

  test('a gate added and an older manifest say nothing', async () => {
    const added = await opened(['members'], gated, {});
    expect(added).toEqual({ ok: true, findings: [], output: expect.any(String) });

    const older = JSON.parse(JSON.stringify(built())) as { routes: Record<string, unknown>[] };
    for (const route of older.routes) for (const key of ['permissions', 'cache']) delete route[key];
    await Bun.write(`${tree.path}/${MANIFEST_FILENAME}`, JSON.stringify(older));
    register(['members'], {});
    expect((await contractDiffOutcome(tree.path, noGit, built())).findings).toEqual([]);
  });

  test('ahead of a breaking change, which is still what reds the step', async () => {
    await writeSources(['members']);
    register(['members', 'gone'], gated);
    await writeAppManifest(tree.path, built());
    register(['members'], {});
    const outcome = await contractDiffOutcome(tree.path, noGit, built());
    expect(outcome.ok).toBe(false);
    expect(outcome.findings.map((one) => one.code)).toEqual([CODE, 'X_MANIFEST_BREAKING']);
    // The exposure is not one of the changes the breaking finding counts.
    expect(outcome.findings[1]?.cause).toStartWith('1 breaking change(s)');
    expect(outcome.findings[1]?.cause).not.toContain('permissions');
  });
});

describe('unit · an exposure on a green step is printed wherever a step is', () => {
  const step = async () => ({
    name: 'contract-diff',
    durationMs: 1,
    ...(await opened(['members'])),
  });

  test('the terminal prints the whole block under a passing step, with no flag', async () => {
    const text = renderHuman({
      ok: true,
      command: 'verify',
      summary: 'all 1 steps passed',
      steps: [await step()],
    });
    expect(text).toContain('✓ contract-diff');
    expect(text).toContain(`${CODE} (${pageOf('members')})`);
    expect(text).toContain('cause: gate removed, org:read -> public: everyone is served /members');
    expect(text).toContain("fix:   policy: { permission: 'org:read' }");
  });

  test('--json carries it as a finding and as a warning, on a step that is ok', async () => {
    const [shown] = (
      JSON.parse(
        renderJson({ ok: true, command: 'verify', summary: '', steps: [await step()] }),
      ) as { steps: Record<string, unknown>[] }
    ).steps;
    expect(shown).toMatchObject({ ok: true, findings: [{ code: CODE }] });
    expect(shown?.['warnings']).toEqual([expect.stringContaining('/members')]);
  });

  test('x verify merge keeps it, and stays green', async () => {
    const merged = mergeParts(
      [{ file: 'part.json', durationMs: 1, steps: [{ ...(await step()), skipped: false }] }],
      undefined,
      ['contract-diff'],
    );
    expect(merged.ok).toBe(true);
    expect(merged.steps?.[0]?.findings.map((one) => one.code)).toEqual([CODE]);
  });
});
